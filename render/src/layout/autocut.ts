// Automatic cuts, decided after ordering and before any geometry.
//
// In plain terms: once each level's order is known, we can see which long
// wires cause crossings. Cutting such a wire turns it into a labelled stub
// pair. A long wire is already a chain of trunk points, one per level, so a
// cut is a local edit: the trunk points of the cut stretch are deleted,
// stubs are slotted in next to the ports they belong to, and a local swap
// pass tidies up. Levels are untouched (the sink is already below the
// source) and nothing is re-swept, so almost no layout work is redone.
//
// Candidates: for each wire, cutting its deepest sink, its two deepest, ...
// (a "tail"), since only a tail removes trunk. A candidate's benefit is the
// crossings on the wire pieces it removes, plus a little credit per level
// of wire removed; it is taken if the benefit beats `threshold` (the price
// of making the reader match two labels). Greedy: best cut first, then
// recount, until nothing is worth cutting.

import type { PortRef } from '../model.js';
import type { LevelGraph, Link, Pin } from './levels.js';
import { linkCrossings, placeAndRefine, type Ordering } from './order.js';
import { edgeKey, portKey, STUB_WEIGHT, stubNodeInfo, type Net, type Structure } from './structure.js';

export interface AutoCutOptions {
  /**
   * 'incremental': edit the ordered level graph in place (local tidy only).
   * 'resweep': the same, then re-run the ordering sweeps from the current order; levels kept.
   * 'relayout': choose the same cuts, then lay out from scratch as if hand-marked.
   */
  mode: 'incremental' | 'resweep' | 'relayout';
  /** A cut must remove a stretch of wire spanning at least this many levels. */
  minSpan: number;
  /** What a cut must save (in crossings, plus length credit) to be worth a pair of stubs. */
  threshold: number;
  /** Credit per level of wire removed, in crossings. */
  lengthWeight: number;
  maxCuts: number;
}

export const defaultAutoCut: AutoCutOptions = {
  mode: 'incremental',
  minSpan: 3,
  threshold: 3,
  lengthWeight: 0.1,
  maxCuts: 20,
};

export interface ChosenCut {
  net: Net;
  sinks: PortRef[];
  score: number;
}

export function chooseCut<R>(s: Structure<R>, lg: LevelGraph, ord: Ordering, o: AutoCutOptions): ChosenCut | null {
  const cr = linkCrossings(s, lg, ord);
  const linksOf = new Map<Net, Link[]>();
  for (const lk of lg.links) {
    if (!linksOf.has(lk.net)) linksOf.set(lk.net, []);
    linksOf.get(lk.net)!.push(lk);
  }
  const isStub = (node: string) => !!s.nodes.get(node)!.cut;
  let best: ChosenCut | null = null;

  for (const net of s.nets) {
    if (net.back || net.cutFrom || isStub(net.source.node)) continue;
    const s0 = lg.levelOf.get(net.source.node)!;
    const candidates = net.sinks.filter((k) => !isStub(k.node) && !s.noCut.has(edgeKey(net.source, k)));
    const levels = [...new Set(candidates.map((k) => lg.levelOf.get(k.node)!))].sort((a, b) => a - b);
    for (const L of levels) {
      const cut = candidates.filter((k) => lg.levelOf.get(k.node)! >= L);
      const cutKeys = new Set(cut.map(portKey));
      const kept = net.sinks.filter((k) => !cutKeys.has(portKey(k)));
      const keptDeepest = Math.max(s0, ...kept.map((k) => lg.levelOf.get(k.node)!));
      const deepestCut = Math.max(...cut.map((k) => lg.levelOf.get(k.node)!));
      if (deepestCut - Math.max(keptDeepest, s0 + 1) < o.minSpan) continue;
      const removed = removedLinks(lg, linksOf.get(net) ?? [], cutKeys, keptDeepest);
      const benefit = removed.reduce((a, lk) => a + cr.get(lk)!, 0) + o.lengthWeight * removed.length;
      const score = benefit - o.threshold;
      if (score > 0 && (!best || score > best.score)) best = { net, sinks: cut, score };
    }
  }
  return best;
}

/** The net's links that go away when `cutKeys` sinks are cut and the trunk at levels >= keptDeepest is removed. */
function removedLinks(lg: LevelGraph, links: Link[], cutKeys: Set<string>, keptDeepest: number): Link[] {
  const trunkGone = (p: Pin) => {
    const e = lg.elems.get(p.elem)!;
    return !e.node && e.level >= keptDeepest;
  };
  return links.filter((lk) => {
    const lowerNode = lg.elems.get(lk.lower.elem)!.node;
    const lowerIsCutSink = lowerNode !== undefined && lk.lower.port !== undefined && cutKeys.has(portKey({ node: lowerNode, port: lk.lower.port }));
    return lowerIsCutSink || trunkGone(lk.upper) || trunkGone(lk.lower);
  });
}

/**
 * Applies a cut to the structure and the ordered level graph, returns the
 * stub label. Stubs are placed and the order tidied by placeAndRefine.
 */
export function applyCut<R>(s: Structure<R>, lg: LevelGraph, ord: Ordering, cut: ChosenCut, labelCharWidth: number): string {
  const { net, sinks } = cut;
  const s0 = lg.levelOf.get(net.source.node)!;
  const cutKeys = new Set(sinks.map(portKey));
  const kept = net.sinks.filter((k) => !cutKeys.has(portKey(k)));
  const keptDeepest = Math.max(s0, ...kept.map((k) => lg.levelOf.get(k.node)!));
  const kind = net.kind;

  // Remove the cut stretch: its links and trunk points.
  const removed = new Set(removedLinks(lg, lg.links.filter((lk) => lk.net === net), cutKeys, keptDeepest));
  lg.links = lg.links.filter((lk) => !removed.has(lk));
  for (const [id, e] of [...lg.elems]) if (e.net === net && e.level >= keptDeepest) lg.elems.delete(id);
  net.sinks = kept;

  const added = new Map<string, Pin>();
  const addStub = (id: string, end: 'source' | 'sink', label: string, level: number) => {
    s.nodes.set(id, stubNodeInfo<R>(id, { label, end, wire: net.source, kind }, labelCharWidth));
    s.nodeOrder.push(id);
    lg.levelOf.set(id, level);
    lg.elems.set(`n:${id}`, { id: `n:${id}`, level, node: id });
    added.set(`n:${id}`, { elem: `n:${id}`, port: end === 'source' ? 'in' : 'out' });
  };

  // Source stub: reuse a hand-marked one on this wire, else add one.
  let label: string;
  const existing = kept.find((k) => s.nodes.get(k.node)!.cut?.end === 'source');
  if (existing) label = s.nodes.get(existing.node)!.cut!.label;
  else {
    label = `#${s.nextLabel++}`;
    const id = `cut-source:auto:${net.source.node}.${net.source.port}`;
    addStub(id, 'source', label, s0 + 1);
    net.sinks.push({ node: id, port: 'in' });
    lg.links.push({ net, level: s0, upper: { elem: `n:${net.source.node}`, port: net.source.port }, lower: { elem: `n:${id}`, port: 'in' } });
  }

  // One sink stub per cut sink, each starting a short wire of its own.
  sinks.forEach((k, i) => {
    const id = `cut-sink:auto:${label}:${i}:${k.node}.${k.port}`;
    const level = lg.levelOf.get(k.node)! - 1;
    addStub(id, 'sink', label, level);
    const tnet: Net = { id: `wire:${id}.out`, source: { node: id, port: 'out' }, sinks: [k], kind, weight: STUB_WEIGHT, back: false, cutFrom: net.source };
    s.nets.push(tnet);
    s.netBySource.set(portKey(tnet.source), tnet);
    lg.links.push({ net: tnet, level, upper: { elem: `n:${id}`, port: 'out' }, lower: { elem: `n:${k.node}`, port: k.port } });
  });

  placeAndRefine(s, lg, ord, added);
  return label;
}
