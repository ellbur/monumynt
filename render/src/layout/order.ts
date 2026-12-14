// Ordering within levels: layer-by-layer barycenter sweeps where every
// reordering is a constrained topological sort, so ordering constraints are
// never broken -- they are part of the sort, not a repair afterwards.
// Barrier columns are reordered the same way, within their partial order.

import type { NodeId } from '../model.js';
import { findCycle, type LevelGraph, type Link, type Pin } from './levels.js';
import type { Structure } from './structure.js';

export interface Ordering {
  levels: string[][];
  /** For each elastic node, its column ids left to right. */
  columns: Map<NodeId, string[]>;
  crossings: number;
}

/** Column constraints per elastic node (structural + from wire constraints). */
function columnPairs<R>(s: Structure<R>, lg: LevelGraph, warn: boolean): Map<NodeId, Array<[string, string]>> {
  const colPairs = new Map<NodeId, Array<[string, string]>>();
  for (const info of s.nodes.values()) {
    if (info.node.type !== 'elastic') continue;
    const pairs = [...info.columnOrder];
    for (const p of lg.extraColumnOrder.get(info.id) ?? []) {
      if (findCycle([...pairs, p])) {
        if (warn) s.warnings.push(`dropped column constraint ${p[0]} < ${p[1]} on ${info.id}`);
      } else pairs.push(p);
    }
    if (findCycle(pairs)) throw new Error(`port order of ${info.id} is cyclic`);
    colPairs.set(info.id, pairs);
  }
  return colPairs;
}

function linksByLevel(lg: LevelGraph) {
  const linksAbove: Link[][] = Array.from({ length: lg.numLevels }, () => []); // links ending on level l
  const linksBelow: Link[][] = Array.from({ length: lg.numLevels }, () => []); // links starting on level l
  for (const lk of lg.links) {
    linksBelow[lk.level].push(lk);
    linksAbove[lk.level + 1].push(lk);
  }
  return { linksAbove, linksBelow };
}

/** How many crossings each link takes part in, under the current order. */
export function linkCrossings<R>(s: Structure<R>, lg: LevelGraph, ord: Ordering): Map<Link, number> {
  const ctx = new OrderContext(s, lg, ord);
  const out = new Map<Link, number>(lg.links.map((lk) => [lk, 0]));
  for (const links of linksByLevel(lg).linksBelow) {
    const ps = links.map((lk) => [ctx.pos(lk.upper), ctx.pos(lk.lower)]);
    for (let i = 0; i < links.length; i++)
      for (let j = i + 1; j < links.length; j++) {
        if (links[i].net === links[j].net) continue;
        if ((ps[i][0] - ps[j][0]) * (ps[i][1] - ps[j][1]) < 0) {
          out.set(links[i], out.get(links[i])! + 1);
          out.set(links[j], out.get(links[j])! + 1);
        }
      }
  }
  return out;
}

/**
 * After the level graph has been edited (cuts): put each new element next
 * to what it connects to, then run the local swap refinement. Nothing is
 * re-swept, so the rest of the order stays as it was.
 */
export function placeAndRefine<R>(s: Structure<R>, lg: LevelGraph, ord: Ordering, added: Map<string, Pin>) {
  // Drop elements that no longer exist.
  ord.levels = ord.levels.map((lv) => lv.filter((id) => lg.elems.has(id)));
  // Pins on the new elements, and the pin each connects to.
  const partner = new Map<string, Pin>();
  for (const lk of lg.links) {
    if (added.has(lk.lower.elem)) partner.set(lk.lower.elem, lk.upper);
    if (added.has(lk.upper.elem)) partner.set(lk.upper.elem, lk.lower);
  }
  let ctx = new OrderContext(s, lg, ord);
  const byLevel = new Map<number, string[]>();
  for (const id of added.keys()) {
    const l = lg.elems.get(id)!.level;
    if (!byLevel.has(l)) byLevel.set(l, []);
    byLevel.get(l)!.push(id);
  }
  for (const [l, ids] of byLevel) {
    const lv = ord.levels[l];
    const keys = new Map<string, number>(lv.map((id, i) => [id, i + 0.5]));
    for (const id of ids) {
      const p = partner.get(id);
      keys.set(id, p ? ctx.pos(p) - ctx.frac(added.get(id)!) + 0.5 : lv.length);
    }
    ord.levels[l] = constrainedSort([...lv, ...ids], lg.levelConstraints[l], (id) => keys.get(id)!);
  }
  ctx = new OrderContext(s, lg, ord);
  const { linksAbove, linksBelow } = linksByLevel(lg);
  refine(ctx, ord, lg, linksAbove, linksBelow, columnPairs(s, lg, false));
  ord.crossings = ctx.totalCrossings(linksBelow);
}

/** Re-runs the barycenter sweeps and refinement, starting from the current order (levels unchanged). */
export function resweep<R>(s: Structure<R>, lg: LevelGraph, ord: Ordering) {
  ord.levels = ord.levels.map((lv) => lv.filter((id) => lg.elems.has(id)));
  const ctx = new OrderContext(s, lg, ord);
  const { linksAbove, linksBelow } = linksByLevel(lg);
  ord.crossings = sweepAndRefine(ctx, ord, lg, linksAbove, linksBelow, columnPairs(s, lg, false));
}

export interface OrderOptions {
  /** Number of starting orders tried (input order, reversed, then seeded shuffles). */
  starts: number;
  /** Refine by sifting (each element tried at every allowed position) as well as adjacent swaps. */
  sifting: boolean;
  /** How an element's partners' positions combine into its sort key. */
  average: 'mean' | 'median';
  /** Direction of the first sweep: from the sources down, or from the sinks up. */
  firstSweep: 'down' | 'up';
}

export const defaultOrderOptions: OrderOptions = { starts: 8, sifting: false, average: 'mean', firstSweep: 'down' };

let currentOpts: OrderOptions = defaultOrderOptions;

export function orderLevels<R>(s: Structure<R>, lg: LevelGraph, opts: OrderOptions = defaultOrderOptions): Ordering {
  currentOpts = opts;
  const colPairs = columnPairs(s, lg, true);

  const { linksAbove, linksBelow } = linksByLevel(lg);

  // Several starting points (input order, reversed, seeded shuffles); the
  // sweeps from each settle into a local optimum and the best one wins.
  // Ties go to the earliest start, so input order is preferred.
  const rand = mulberry32(12345);
  const starts: Array<(xs: string[]) => (id: string) => number> = [
    (xs) => (id) => xs.indexOf(id),
    (xs) => (id) => -xs.indexOf(id),
    ...Array.from({ length: Math.max(0, opts.starts - 2) }, () => () => {
      const keys = new Map<string, number>();
      return (id: string) => {
        if (!keys.has(id)) keys.set(id, rand());
        return keys.get(id)!;
      };
    }),
  ];

  let ord!: Ordering;
  let ctx!: OrderContext<R>;
  let best: ReturnType<typeof snapshot> | undefined;
  let bestC = Infinity;
  for (const start of starts) {
    ord = {
      levels: lg.byLevel.map((lv, l) => constrainedSort(lv, lg.levelConstraints[l], start(lv))),
      columns: new Map(),
      crossings: 0,
    };
    for (const [id, pairs] of colPairs) {
      const cols = s.nodes.get(id)!.columns.map((c) => c.id);
      ord.columns.set(id, constrainedSort(cols, pairs, start(cols)));
    }
    ctx = new OrderContext(s, lg, ord);
    const c = sweepAndRefine(ctx, ord, lg, linksAbove, linksBelow, colPairs);
    if (c < bestC) {
      bestC = c;
      best = snapshot(ord);
    }
    if (bestC === 0) break;
  }
  restore(ord, best!);
  ctx = new OrderContext(s, lg, ord);

  ord.crossings = ctx.totalCrossings(linksBelow);
  return ord;
}

function sweepAndRefine<R>(
  ctx: OrderContext<R>,
  ord: Ordering,
  lg: LevelGraph,
  linksAbove: Link[][],
  linksBelow: Link[][],
  colPairs: Map<NodeId, Array<[string, string]>>,
): number {
  let best = snapshot(ord);
  let bestC = ctx.totalCrossings(linksBelow);
  for (let iter = 0; iter < 24 && bestC > 0; iter++) {
    const down = (iter % 2 === 0) === (currentOpts.firstSweep === 'down');
    const range = down ? [...Array(lg.numLevels).keys()].slice(1) : [...Array(lg.numLevels).keys()].reverse().slice(1);
    for (const l of range) ctx.reorderLevel(l, down ? linksAbove[l] : linksBelow[l], down, colPairs);
    const c = ctx.totalCrossings(linksBelow);
    if (c < bestC) {
      bestC = c;
      best = snapshot(ord);
    }
  }
  restore(ord, best);
  for (let l = 0; l < lg.numLevels; l++) ctx.reindex(l);
  refine(ctx, ord, lg, linksAbove, linksBelow, colPairs);
  if (currentOpts.sifting) {
    for (let pass = 0; pass < 4; pass++) {
      const moved = sift(ctx, ord, lg, linksAbove, linksBelow);
      refine(ctx, ord, lg, linksAbove, linksBelow, colPairs);
      if (!moved) break;
    }
  }
  return ctx.totalCrossings(linksBelow);
}

/**
 * Sifting: take each element out of its level and put it back at the
 * allowed position with the fewest crossings (ordering constraints decide
 * which positions are allowed). Returns whether anything improved.
 */
function sift<R>(ctx: OrderContext<R>, ord: Ordering, lg: LevelGraph, linksAbove: Link[][], linksBelow: Link[][]): boolean {
  let improved = false;
  for (let l = 0; l < lg.numLevels; l++) {
    const pairs = lg.levelConstraints[l];
    const local = () => ctx.crossings(linksAbove[l]) + ctx.crossings(linksBelow[l]);
    for (const e of [...ord.levels[l]]) {
      const lv = ord.levels[l];
      const before = local();
      const from = lv.indexOf(e);
      lv.splice(from, 1);
      const mustLeft = new Set(pairs.filter(([, b]) => b === e).map(([a]) => a));
      const mustRight = new Set(pairs.filter(([a]) => a === e).map(([, b]) => b));
      let lo = 0, hi = lv.length;
      lv.forEach((id, i) => {
        if (mustLeft.has(id)) lo = Math.max(lo, i + 1);
        if (mustRight.has(id)) hi = Math.min(hi, i);
      });
      let best = from, bestC = before;
      for (let p = lo; p <= hi; p++) {
        if (p === from) continue;
        lv.splice(p, 0, e);
        ctx.reindex(l);
        const c = local();
        lv.splice(p, 1);
        if (c < bestC) (bestC = c), (best = p);
      }
      lv.splice(best, 0, e);
      ctx.reindex(l);
      if (best !== from) improved = true;
    }
  }
  return improved;
}

/**
 * Local refinement: swap adjacent elements, and adjacent barrier columns,
 * when that removes crossings and no constraint forbids it.
 */
function refine<R>(
  ctx: OrderContext<R>,
  ord: Ordering,
  lg: LevelGraph,
  linksAbove: Link[][],
  linksBelow: Link[][],
  colPairs: Map<NodeId, Array<[string, string]>>,
) {
  for (let pass = 0; pass < 6; pass++) {
    let improved = false;
    for (let l = 0; l < lg.numLevels; l++) {
      const local = () => ctx.crossings(linksAbove[l]) + ctx.crossings(linksBelow[l]);
      const lv = ord.levels[l];
      const direct = new Set(lg.levelConstraints[l].map(([a, b]) => `${a}|${b}`));
      for (let i = 0; i + 1 < lv.length; i++) {
        if (direct.has(`${lv[i]}|${lv[i + 1]}`)) continue;
        const before = local();
        [lv[i], lv[i + 1]] = [lv[i + 1], lv[i]];
        ctx.reindex(l);
        if (local() < before) improved = true;
        else {
          [lv[i], lv[i + 1]] = [lv[i + 1], lv[i]];
          ctx.reindex(l);
        }
      }
      for (const id of lv) {
        const node = lg.elems.get(id)!.node;
        const cols = node ? ord.columns.get(node) : undefined;
        if (!cols) continue;
        const cdirect = new Set(colPairs.get(node!)!.map(([a, b]) => `${a}|${b}`));
        for (let i = 0; i + 1 < cols.length; i++) {
          if (cdirect.has(`${cols[i]}|${cols[i + 1]}`)) continue;
          const before = local();
          [cols[i], cols[i + 1]] = [cols[i + 1], cols[i]];
          if (local() < before) improved = true;
          else [cols[i], cols[i + 1]] = [cols[i + 1], cols[i]];
        }
      }
    }
    if (!improved) break;
  }
}

/** Small seeded PRNG, so layouts are deterministic. */
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class OrderContext<R> {
  private index = new Map<string, number>();
  constructor(private s: Structure<R>, private lg: LevelGraph, private ord: Ordering) {
    for (let l = 0; l < lg.numLevels; l++) this.reindex(l);
  }

  reindex(l: number) {
    this.ord.levels[l].forEach((id, i) => this.index.set(id, i));
  }

  /** Where a pin sits within its element, as a fraction of the element's slot. */
  frac(pin: Pin): number {
    const e = this.lg.elems.get(pin.elem)!;
    if (!e.node || pin.port === undefined) return 0.5;
    const info = this.s.nodes.get(e.node)!;
    const n = info.node;
    if (n.type === 'fixed') {
      const p = n.inputs.find((q) => q.id === pin.port) ?? n.outputs.find((q) => q.id === pin.port)!;
      return n.width > 0 ? Math.min(0.99, Math.max(0.01, p.x / n.width)) : 0.5;
    }
    const cols = this.ord.columns.get(e.node)!;
    return (cols.indexOf(info.columnOf.get(pin.port)!) + 0.5) / cols.length;
  }

  pos(pin: Pin): number {
    return this.index.get(pin.elem)! + this.frac(pin);
  }

  crossings(links: Link[]): number {
    let c = 0;
    const ps = links.map((lk) => [this.pos(lk.upper), this.pos(lk.lower)]);
    for (let i = 0; i < links.length; i++)
      for (let j = i + 1; j < links.length; j++) {
        if (links[i].net === links[j].net) continue;
        if ((ps[i][0] - ps[j][0]) * (ps[i][1] - ps[j][1]) < 0) c++;
      }
    return c;
  }

  totalCrossings(linksBelow: Link[][]): number {
    return linksBelow.reduce((a, ls) => a + this.crossings(ls), 0);
  }

  reorderLevel(l: number, links: Link[], down: boolean, colPairs: Map<NodeId, Array<[string, string]>>) {
    const lv = this.ord.levels[l];
    const near = (lk: Link) => (down ? lk.lower : lk.upper); // pin on this level
    const far = (lk: Link) => (down ? lk.upper : lk.lower); // pin on the neighbouring level

    // Barrier columns first: each column moves toward what it connects to.
    for (const id of lv) {
      const node = this.lg.elems.get(id)!.node;
      if (!node || !this.ord.columns.has(node)) continue;
      const info = this.s.nodes.get(node)!;
      const cols = this.ord.columns.get(node)!;
      const targets = new Map<string, number[]>();
      for (const lk of links) {
        const p = near(lk);
        if (p.elem !== id || p.port === undefined) continue;
        const c = info.columnOf.get(p.port)!;
        if (!targets.has(c)) targets.set(c, []);
        targets.get(c)!.push(this.pos(far(lk)));
      }
      if (targets.size === 0) continue;
      const base = this.index.get(id)!;
      const key = (c: string) => {
        const t = targets.get(c);
        return t ? avg(t) : base + (cols.indexOf(c) + 0.5) / cols.length;
      };
      const keys = new Map(cols.map((c) => [c, key(c)]));
      this.ord.columns.set(node, constrainedSort(cols, colPairs.get(node)!, (c) => keys.get(c)!));
    }

    // Then the elements: each moves so its pins line up with their partners.
    const targets = new Map<string, number[]>();
    for (const lk of links) {
      const p = near(lk);
      if (!targets.has(p.elem)) targets.set(p.elem, []);
      targets.get(p.elem)!.push(this.pos(far(lk)) - this.frac(p) + 0.5);
    }
    const keys = new Map(lv.map((id) => [id, targets.has(id) ? avg(targets.get(id)!) : this.index.get(id)! + 0.5]));
    this.ord.levels[l] = constrainedSort(lv, this.lg.levelConstraints[l], (id) => keys.get(id)!);
    this.reindex(l);
  }
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs: number[]) => {
  const v = [...xs].sort((a, b) => a - b), h = v.length >> 1;
  return v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2;
};
const avg = (xs: number[]) => (currentOpts.average === 'median' ? median(xs) : mean(xs));

/**
 * Topological sort of `items` under [left, right] pairs, always taking the
 * available item with the smallest key (ties keep the current order).
 */
export function constrainedSort(items: string[], pairs: Array<[string, string]>, key: (id: string) => number): string[] {
  const inSet = new Set(items);
  const indeg = new Map(items.map((i) => [i, 0]));
  const succ = new Map<string, string[]>();
  for (const [a, b] of pairs) {
    if (!inSet.has(a) || !inSet.has(b)) continue;
    indeg.set(b, indeg.get(b)! + 1);
    if (!succ.has(a)) succ.set(a, []);
    succ.get(a)!.push(b);
  }
  const k = new Map(items.map((i, idx) => [i, [key(i), idx] as const]));
  const avail = items.filter((i) => indeg.get(i) === 0);
  const out: string[] = [];
  while (avail.length) {
    avail.sort((a, b) => k.get(a)![0] - k.get(b)![0] || k.get(a)![1] - k.get(b)![1]);
    const next = avail.shift()!;
    out.push(next);
    for (const m of succ.get(next) ?? []) {
      indeg.set(m, indeg.get(m)! - 1);
      if (indeg.get(m) === 0) avail.push(m);
    }
  }
  if (out.length !== items.length) throw new Error('constrainedSort: cyclic constraints');
  return out;
}

function snapshot(o: Ordering) {
  return { levels: o.levels.map((l) => [...l]), columns: new Map([...o.columns].map(([k, v]) => [k, [...v]])) };
}
function restore(o: Ordering, s: ReturnType<typeof snapshot>) {
  o.levels = s.levels;
  o.columns = s.columns;
}
