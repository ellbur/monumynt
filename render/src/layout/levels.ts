// Level assignment, and the level graph: real nodes plus one "trunk"
// point per wire per level it passes through.
//
// Levels come from an LP: every forward edge goes down at least one level,
// and the cost of a wire is how far its deepest sink is below its source
// (a wire is one trunk, so it costs its depth, not the sum over sinks).
//
// Ordering constraints are checked per level; when constraints among the
// elements of one level form a cycle, a separation constraint pushes one
// of the nodes involved to a lower level and the levels are re-solved.

import { LP } from '../lp.js';
import type { NodeId, OrderRef, PortId } from '../model.js';
import { portKey, type Net, type Structure } from './structure.js';

export interface Elem {
  id: string;
  level: number;
  /** Real node id, or undefined for a trunk point. */
  node?: NodeId;
  /** The wire a trunk point belongs to. */
  net?: Net;
}

/** A point where a wire touches an element: a port, or a trunk point. */
export interface Pin {
  elem: string;
  port?: PortId;
}

/** A wire between two adjacent levels: `upper` on level L, `lower` on L+1. */
export interface Link {
  net: Net;
  level: number;
  upper: Pin;
  lower: Pin;
}

export interface LevelGraph {
  levelOf: Map<NodeId, number>;
  numLevels: number;
  elems: Map<string, Elem>;
  /** Elements per level, in initial order. */
  byLevel: string[][];
  links: Link[];
  /** For each net and level, the pins carrying it there. */
  carriers: Map<string, Map<number, Pin[]>>;
  /** Per-level required [left, right] element pairs (acyclic). */
  levelConstraints: Array<Array<[string, string]>>;
  /** Per elastic node, extra required [left, right] column pairs from wire constraints. */
  extraColumnOrder: Map<NodeId, Array<[string, string]>>;
}

export function assignLevels<R>(s: Structure<R>, constraints: { left: OrderRef; right: OrderRef }[]): LevelGraph {
  const separations: Array<[NodeId, NodeId]> = [...s.separations];
  for (let iter = 0; iter < 50; iter++) {
    const levelOf = solveLevels(s, separations);
    const lg = buildLevelGraph(s, levelOf);
    const conflict = applyConstraints(s, lg, constraints);
    if (!conflict) return lg;
    if (conflict.type === 'separate') {
      separations.push(conflict.pair);
    } else {
      s.warnings.push(`dropped ordering constraint ${conflict.description}`);
      constraints = constraints.filter((c) => c !== conflict.constraint);
    }
  }
  throw new Error('level assignment did not converge');
}

function solveLevels<R>(s: Structure<R>, separations: Array<[NodeId, NodeId]>): Map<NodeId, number> {
  const lp = new LP();
  const L = (n: NodeId) => `L_${n}`;
  for (const id of s.nodes.keys()) lp.variable(L(id), 1e-3); // tie-break: prefer high
  for (const net of s.nets) {
    if (net.back) continue;
    const depth = `D_${net.id}`;
    lp.variable(depth, net.weight);
    lp.variable(L(net.source.node), -net.weight);
    for (const sink of net.sinks) {
      lp.atLeast([[L(sink.node), 1], [L(net.source.node), -1]], 1);
      lp.atLeast([[depth, 1], [L(sink.node), -1]], 0);
    }
  }
  for (const [a, b] of separations) lp.atLeast([[L(b), 1], [L(a), -1]], 1);
  // Pinned nodes: top ones sit at or above everything, bottom ones at or below.
  const pins = pinned(s);
  for (const [p, where] of pins)
    for (const id of s.nodes.keys())
      if (id !== p && pins.get(id) !== where)
        lp.atLeast(where === 'top' ? [[L(id), 1], [L(p), -1]] : [[L(p), 1], [L(id), -1]], 0);
  // ... and all pinned to one edge share a level.
  for (const where of ['top', 'bottom'] as const) {
    const same = [...pins].filter(([, w]) => w === where).map(([p]) => p);
    for (let i = 0; i + 1 < same.length; i++) lp.equal([[L(same[i]), 1], [L(same[i + 1]), -1]], 0);
  }
  const sol = lp.solve();
  const levelOf = new Map<NodeId, number>();
  if (sol) {
    for (const id of s.nodes.keys()) levelOf.set(id, Math.round(sol.get(L(id)) ?? 0));
    if (respects(s, levelOf, separations)) return normalize(levelOf);
  }
  // Fallback: longest path from the sources, then pinned nodes moved to the edges.
  const lv = normalize(longestPath(s, separations));
  const last = Math.max(0, ...lv.values());
  for (const [p, where] of pins) lv.set(p, where === 'top' ? 0 : last);
  return lv;
}

function pinned<R>(s: Structure<R>): Map<NodeId, 'top' | 'bottom'> {
  const m = new Map<NodeId, 'top' | 'bottom'>();
  for (const [id, info] of s.nodes) if (info.node.pin) m.set(id, info.node.pin);
  return m;
}

function respects<R>(s: Structure<R>, lv: Map<NodeId, number>, sep: Array<[NodeId, NodeId]>) {
  for (const net of s.nets) {
    if (net.back) continue;
    for (const k of net.sinks) if (lv.get(k.node)! < lv.get(net.source.node)! + 1) return false;
  }
  return sep.every(([a, b]) => lv.get(b)! >= lv.get(a)! + 1);
}

function longestPath<R>(s: Structure<R>, sep: Array<[NodeId, NodeId]>): Map<NodeId, number> {
  const lv = new Map<NodeId, number>();
  for (const id of s.nodes.keys()) lv.set(id, 0);
  const pairs: Array<[NodeId, NodeId]> = [...sep];
  for (const net of s.nets) if (!net.back) for (const k of net.sinks) pairs.push([net.source.node, k.node]);
  for (let i = 0; i <= s.nodes.size; i++) {
    let changed = false;
    for (const [a, b] of pairs)
      if (lv.get(b)! < lv.get(a)! + 1) {
        lv.set(b, lv.get(a)! + 1);
        changed = true;
      }
    if (!changed) break;
  }
  return lv;
}

function normalize(lv: Map<NodeId, number>) {
  const min = Math.min(0, ...lv.values());
  const min2 = Math.min(...lv.values());
  const shift = isFinite(min2) ? min2 : min;
  for (const [k, v] of lv) lv.set(k, v - shift);
  return lv;
}

function buildLevelGraph<R>(s: Structure<R>, levelOf: Map<NodeId, number>): LevelGraph {
  const numLevels = Math.max(0, ...levelOf.values()) + 1;
  const elems = new Map<string, Elem>();
  const byLevel: string[][] = Array.from({ length: numLevels }, () => []);
  for (const id of s.nodeOrder) {
    const e: Elem = { id: `n:${id}`, level: levelOf.get(id)!, node: id };
    elems.set(e.id, e);
  }
  const links: Link[] = [];
  const carriers = new Map<string, Map<number, Pin[]>>();
  const carry = (net: Net, level: number, pin: Pin) => {
    if (!carriers.has(net.id)) carriers.set(net.id, new Map());
    const m = carriers.get(net.id)!;
    if (!m.has(level)) m.set(level, []);
    m.get(level)!.push(pin);
  };
  const trunkOf = new Map<string, string>(); // `${net}@${level}` -> elem id

  for (const net of s.nets) {
    if (net.back) continue;
    const src = levelOf.get(net.source.node)!;
    const deepest = Math.max(...net.sinks.map((k) => levelOf.get(k.node)!));
    carry(net, src, { elem: `n:${net.source.node}`, port: net.source.port });
    for (let l = src + 1; l < deepest; l++) {
      const e: Elem = { id: `t:${net.id}@${l}`, level: l, net };
      elems.set(e.id, e);
      trunkOf.set(`${net.id}@${l}`, e.id);
      carry(net, l, { elem: e.id });
    }
    const upperAt = (l: number): Pin =>
      l === src ? { elem: `n:${net.source.node}`, port: net.source.port } : { elem: trunkOf.get(`${net.id}@${l}`)! };
    for (let l = src + 1; l < deepest; l++) links.push({ net, level: l - 1, upper: upperAt(l - 1), lower: { elem: trunkOf.get(`${net.id}@${l}`)! } });
    for (const k of net.sinks) {
      const l = levelOf.get(k.node)!;
      const pin = { elem: `n:${k.node}`, port: k.port };
      carry(net, l, pin);
      links.push({ net, level: l - 1, upper: upperAt(l - 1), lower: pin });
    }
  }

  // Initial order: depth-first from the sources in input order, so that
  // things drawn together in the input stay together.
  const succ = new Map<string, string[]>();
  for (const lk of links) {
    if (!succ.has(lk.upper.elem)) succ.set(lk.upper.elem, []);
    succ.get(lk.upper.elem)!.push(lk.lower.elem);
  }
  const seen = new Set<string>();
  const visit = (id: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    byLevel[elems.get(id)!.level].push(id);
    for (const n of succ.get(id) ?? []) visit(n);
  };
  const roots = [...elems.values()].filter((e) => e.node).sort((a, b) => a.level - b.level);
  for (const e of roots) visit(e.id);
  for (const e of elems.values()) visit(e.id);

  return {
    levelOf,
    numLevels,
    elems,
    byLevel,
    links,
    carriers,
    levelConstraints: Array.from({ length: numLevels }, () => []),
    extraColumnOrder: new Map(),
  };
}

type Conflict =
  | { type: 'separate'; pair: [NodeId, NodeId] }
  | { type: 'drop'; constraint: { left: OrderRef; right: OrderRef }; description: string };

/**
 * Turns ordering constraints into per-level element pairs (and per-barrier
 * column pairs). Returns a conflict if some level's pairs are cyclic.
 */
function applyConstraints<R>(
  s: Structure<R>,
  lg: LevelGraph,
  constraints: { left: OrderRef; right: OrderRef }[],
): Conflict | null {
  const origin = new Map<string, { left: OrderRef; right: OrderRef }>();
  const pinsAt = (ref: OrderRef, level: number): Pin[] => {
    if ('node' in ref) return lg.levelOf.get(ref.node) === level ? [{ elem: `n:${ref.node}` }] : [];
    const net = s.netBySource.get(portKey(ref.wire));
    return net ? lg.carriers.get(net.id)?.get(level) ?? [] : [];
  };
  const describe = (r: OrderRef) => ('node' in r ? r.node : `wire ${r.wire.node}.${r.wire.port}`);

  for (const c of constraints) {
    for (let l = 0; l < lg.numLevels; l++) {
      for (const a of pinsAt(c.left, l))
        for (const b of pinsAt(c.right, l)) {
          if (a.elem === b.elem) {
            // Same element: only meaningful as a port order inside a barrier.
            const node = lg.elems.get(a.elem)!.node;
            const info = node ? s.nodes.get(node) : undefined;
            if (info?.node.type === 'elastic' && a.port && b.port) {
              const ca = info.columnOf.get(a.port)!, cb = info.columnOf.get(b.port)!;
              if (ca !== cb) {
                if (!lg.extraColumnOrder.has(node!)) lg.extraColumnOrder.set(node!, []);
                lg.extraColumnOrder.get(node!)!.push([ca, cb]);
              }
            }
            continue;
          }
          const pair: [string, string] = [a.elem, b.elem];
          origin.set(`${l}|${a.elem}|${b.elem}`, c);
          lg.levelConstraints[l].push(pair);
        }
    }
  }

  for (let l = 0; l < lg.numLevels; l++) {
    const cycle = findCycle(lg.levelConstraints[l]);
    if (!cycle) continue;
    const real = cycle.filter((id) => lg.elems.get(id)!.node);
    if (real.length >= 2) {
      return { type: 'separate', pair: [lg.elems.get(real[0])!.node!, lg.elems.get(real[real.length - 1])!.node!] };
    }
    const c = origin.get(`${l}|${cycle[cycle.length - 1]}|${cycle[0]}`) ?? origin.get(`${l}|${cycle[0]}|${cycle[1]}`)!;
    return { type: 'drop', constraint: c, description: `${describe(c.left)} < ${describe(c.right)}` };
  }
  return null;
}

/** Returns the elements of some cycle in the order they occur, or null. */
export function findCycle(pairs: Array<[string, string]>): string[] | null {
  const succ = new Map<string, string[]>();
  for (const [a, b] of pairs) {
    if (!succ.has(a)) succ.set(a, []);
    succ.get(a)!.push(b);
  }
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  let found: string[] | null = null;
  const visit = (n: string) => {
    state.set(n, 1);
    stack.push(n);
    for (const m of succ.get(n) ?? []) {
      if (found) return;
      const st = state.get(m);
      if (st === 1) {
        found = stack.slice(stack.indexOf(m));
        return;
      }
      if (st === undefined) visit(m);
    }
    stack.pop();
    state.set(n, 2);
  };
  for (const n of succ.keys()) {
    if (found) break;
    if (!state.has(n)) visit(n);
  }
  return found;
}
