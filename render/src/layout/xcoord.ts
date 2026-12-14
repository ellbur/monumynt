// Horizontal coordinates: one LP over the whole diagram. Elements keep
// their order with minimum gaps; barrier columns keep their order with
// minimum spacing (the barrier stretches to fit); the objective is to make
// every wire segment between adjacent levels as vertical as possible,
// weighting trunk-to-trunk segments most so long wires run straight.

import { LP } from '../lp.js';
import type { NodeId } from '../model.js';
import type { LevelGraph, Pin } from './levels.js';
import type { Ordering } from './order.js';
import type { Structure } from './structure.js';

export interface XOptions {
  nodeGap: number;
  trunkGap: number;
  trunkNodeGap: number;
  columnGap: number;
  barrierPadding: number;
}

export interface XResult {
  /** Left edge and width of each element (width 0 for trunk points). */
  left: Map<string, number>;
  width: Map<string, number>;
  /** Absolute x of each port: key `${node}\0${port}`. */
  portX: Map<string, number>;
  pinX: (pin: Pin) => number;
}

export function assignX<R>(s: Structure<R>, lg: LevelGraph, ord: Ordering, o: XOptions): XResult {
  const lp = new LP();
  const X = (e: string) => `X_${e}`;
  const R_ = (e: string) => `R_${e}`;
  const C = (node: NodeId, col: string) => `C_${node}\u0001${col}`;
  /** Space between neighbours on a level: trunks are packed tighter; a node may ask for less room (spacing). */
  const gapBetween = (a: string, b: string) => {
    const na = nodeOf(a), nb = nodeOf(b);
    if (!na && !nb) return o.trunkGap;
    if (!na || !nb) return o.trunkNodeGap;
    const sp = (id: NodeId) => { const g = s.nodes.get(id)!.node; return (g.type === 'fixed' ? g.spacing : undefined) ?? o.nodeGap; };
    return Math.max(sp(na), sp(nb));
  };

  const nodeOf = (e: string) => lg.elems.get(e)!.node;
  const fixedWidth = (e: string) => {
    const n = nodeOf(e);
    if (!n) return 0;
    const g = s.nodes.get(n)!.node;
    return g.type === 'fixed' ? g.width : undefined;
  };

  // Left/right edge expressions as [var, offset].
  const leftOf = (e: string): [string, number] => [X(e), 0];
  const rightOf = (e: string): [string, number] => {
    const w = fixedWidth(e);
    return w === undefined ? [R_(e), 0] : [X(e), w];
  };

  for (const lv of ord.levels) {
    for (const e of lv) {
      lp.variable(X(e), 1e-3);
      const n = nodeOf(e);
      const g = n ? s.nodes.get(n)!.node : undefined;
      if (g?.type === 'elastic') {
        const cols = ord.columns.get(n!)!;
        const pad = g.padding ?? o.barrierPadding;
        const padL = typeof pad === 'number' ? pad : pad.left;
        const padR = typeof pad === 'number' ? pad : pad.right;
        const gap = g.columnGap ?? o.columnGap;
        lp.variable(R_(e), 0.05);
        lp.variable(X(e), -0.05);
        lp.atLeast([[R_(e), 1], [X(e), -1]], g.minWidth ?? 0);
        if (cols.length) {
          lp.atLeast([[C(n!, cols[0]), 1], [X(e), -1]], padL);
          lp.atLeast([[R_(e), 1], [C(n!, cols[cols.length - 1]), -1]], padR);
        }
        // Columns in one group sit exactly groupGap apart; everything else keeps
        // at least the column gap, and at least 1.5 x groupGap.
        const groupGap = g.groupGap ?? 34;
        const groupOf = new Map<string, [number, number]>();
        s.nodes.get(n!)!.columnGroups.forEach((cg, gi) => cg.forEach((c, k) => groupOf.set(c, [gi, k])));
        for (let i = 0; i + 1 < cols.length; i++) {
          const a = groupOf.get(cols[i]), b = groupOf.get(cols[i + 1]);
          const terms: Array<[string, number]> = [[C(n!, cols[i + 1]), 1], [C(n!, cols[i]), -1]];
          if (a && b && a[0] === b[0] && b[1] === a[1] + 1) lp.equal(terms, groupGap);
          else lp.atLeast(terms, Math.max(gap, 1.5 * groupGap));
        }
        // A wire crossing inside the barrier: keep its two ends near each other.
        const colOf = s.nodes.get(n!)!.columnOf;
        (g.links ?? []).forEach(([a, b], k) => {
          const ca = colOf.get(a), cb = colOf.get(b);
          if (ca && cb && ca !== cb) lp.absDiff(C(n!, ca), 0, C(n!, cb), 0, 0.5, `bl${e}\u0001${k}`);
        });
      }
    }
    for (let i = 0; i + 1 < lv.length; i++) {
      const a = lv[i], b = lv[i + 1];
      const gap = gapBetween(a, b);
      const [rv, ro] = rightOf(a);
      const [lv2, lo] = leftOf(b);
      lp.atLeast([[lv2, 1], [rv, -1]], gap + ro - lo);
    }
  }

  const pinTerm = (pin: Pin): [string, number] => {
    const e = pin.elem;
    const n = nodeOf(e);
    if (!n || pin.port === undefined) return [X(e), 0];
    const info = s.nodes.get(n)!;
    const g = info.node;
    if (g.type === 'fixed') {
      const p = g.inputs.find((q) => q.id === pin.port) ?? g.outputs.find((q) => q.id === pin.port)!;
      return [X(e), p.x];
    }
    return [C(n, info.columnOf.get(pin.port)!), 0];
  };

  lg.links.forEach((lk, i) => {
    const tu = !nodeOf(lk.upper.elem), tl = !nodeOf(lk.lower.elem);
    const w = (tu && tl ? 8 : tu || tl ? 2 : 1) * lk.net.weight;
    const [a, oa] = pinTerm(lk.upper);
    const [b, ob] = pinTerm(lk.lower);
    lp.absDiff(a, oa, b, ob, w, `l${i}`);
  });

  const sol = lp.solve();
  if (!sol) throw new Error('x-coordinate LP infeasible');
  const vals = new Map(sol);
  const val = (v: string) => vals.get(v) ?? 0;

  straighten();

  /**
   * The LP is indifferent between a 4px jog on one wire and a 4px jog on
   * the next, and it knows nothing about different wires running almost
   * on top of each other. This pass nudges fixed nodes and trunk points
   * (within their gaps) to remove small jogs and near-collinear verticals.
   */
  function straighten() {
    const JOG = 10, NEAR = 7, PENALTY = 20;
    const linksOf = new Map<string, typeof lg.links>();
    for (const lk of lg.links)
      for (const e of [lk.upper.elem, lk.lower.elem]) {
        if (!linksOf.has(e)) linksOf.set(e, []);
        linksOf.get(e)!.push(lk);
      }
    // Pins of other wires in each channel: tops (on level c) and bottoms (on level c+1).
    const byChannel = new Map<number, typeof lg.links>();
    for (const lk of lg.links) {
      if (!byChannel.has(lk.level)) byChannel.set(lk.level, []);
      byChannel.get(lk.level)!.push(lk);
    }
    const px = (pin: Pin) => {
      const [v, off] = pinTerm(pin);
      return val(v) + off;
    };
    const weight = (lk: (typeof lg.links)[number]) =>
      (!nodeOf(lk.upper.elem) && !nodeOf(lk.lower.elem) ? 8 : !nodeOf(lk.upper.elem) || !nodeOf(lk.lower.elem) ? 2 : 1) * lk.net.weight;
    const localCost = (e: string) => {
      let c = 0;
      for (const lk of linksOf.get(e) ?? []) {
        const d = Math.abs(px(lk.upper) - px(lk.lower));
        c += weight(lk) * d + (d > 0.01 && d < JOG ? PENALTY : 0);
        // near-collinear with another wire's vertical in the same channel
        const mine = lk.upper.elem === e ? lk.upper : lk.lower;
        const x = px(mine);
        for (const other of byChannel.get(lk.level) ?? []) {
          if (other.net === lk.net) continue;
          const theirs = lk.upper.elem === e ? other.lower : other.upper;
          const dd = Math.abs(px(theirs) - x);
          if (dd > 0.01 && dd < NEAR) c += PENALTY;
        }
      }
      return c;
    };
    for (let round = 0; round < 4; round++) {
      let moved = false;
      for (const lv of ord.levels)
        lv.forEach((e, i) => {
          if (fixedWidth(e) === undefined) return; // barriers stay where the LP put them
          const cur = val(X(e));
          const lo = i > 0 ? (() => {
            const a = lv[i - 1];
            const gap = gapBetween(a, e);
            const [rv, ro] = rightOf(a);
            return val(rv) + ro + gap;
          })() : -Infinity;
          const hi = i + 1 < lv.length ? (() => {
            const b = lv[i + 1];
            const gap = gapBetween(e, b);
            return val(X(b)) - gap - fixedWidth(e)!;
          })() : Infinity;
          const cands = new Set<number>([cur]);
          for (const lk of linksOf.get(e) ?? []) {
            const mine = lk.upper.elem === e ? lk.upper : lk.lower;
            const theirs = lk.upper.elem === e ? lk.lower : lk.upper;
            cands.add(cur + px(theirs) - px(mine));
          }
          const base = localCost(e);
          let best = cur, bestC = base;
          for (const x of cands) {
            if (x < Math.max(0, lo) - 1e-6 || x > hi + 1e-6) continue;
            vals.set(X(e), x);
            const c = localCost(e);
            if (c < bestC - 1e-6) (bestC = c), (best = x);
          }
          vals.set(X(e), best);
          if (best !== cur) moved = true;
        });
      if (!moved) break;
    }
  }

  const left = new Map<string, number>();
  const width = new Map<string, number>();
  const portX = new Map<string, number>();
  for (const lv of ord.levels)
    for (const e of lv) {
      const x = val(X(e));
      left.set(e, x);
      const fw = fixedWidth(e);
      width.set(e, fw === undefined ? val(R_(e)) - x : fw);
      const n = nodeOf(e);
      if (n) {
        const info = s.nodes.get(n)!;
        for (const p of [...info.node.inputs, ...info.node.outputs]) {
          const [v, off] = pinTerm({ elem: e, port: p.id });
          portX.set(`${n}\u0000${p.id}`, val(v) + off);
        }
      }
    }
  const pinX = (pin: Pin) => {
    const [v, off] = pinTerm(pin);
    return val(v) + off;
  };
  return { left, width, portX, pinX };
}
