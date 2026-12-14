// Vertical placement and wire routing.
//
// The diagram alternates level bands (holding nodes) and channels (holding
// the horizontal runs of wires). Each channel is routed on its own: every
// wire that has to move sideways between two levels gets a horizontal
// track, and a channel is only as tall as its tracks need. That is where
// routing room comes from -- no synthetic levels.
//
// Track order is chosen to avoid crossings: for each pair of overlapping
// runs we count the crossings each stacking order would cause, then stack
// greedily in an order that respects the preferences.

import type { NodeId, PlacedNode, PlacedThread, PlacedWire, Point, Thread, ThreadAnchor } from '../model.js';
import type { LevelGraph } from './levels.js';
import { portKey, type Net, type Structure } from './structure.js';
import type { XResult } from './xcoord.js';

export interface RouteOptions {
  minChannel: number;
  trackGap: number;
  laneGap: number;
  margin: number;
  /** Approximate width per character of a thread label, to keep labels clear of nodes. */
  labelCharWidth: number;
}

interface Run {
  net: Net;
  /** x where the wire enters from above (undefined: enters from the side). */
  top?: number;
  /** xs where the wire leaves downward. */
  bottoms: number[];
  /** x of a side lane the run extends to (back edges). */
  side?: number;
  track?: number;
}

const EPS = 0.5;
/** Verticals of different wires closer than this read as one wire. */
const NEAR = 7;

function span(r: Run): [number, number] {
  const xs = [...r.bottoms, ...(r.top !== undefined ? [r.top] : []), ...(r.side !== undefined ? [r.side] : [])];
  return [Math.min(...xs), Math.max(...xs)];
}

function isStraight(r: Run) {
  if (r.side !== undefined || r.top === undefined) return false;
  return r.bottoms.every((x) => Math.abs(x - r.top!) < EPS);
}

/** Crossings caused if run `a` is stacked above run `b`. */
function costAbove(a: Run, b: Run): number {
  const [amin, amax] = span(a);
  const [bmin, bmax] = span(b);
  let c = 0;
  if (b.top !== undefined && b.top > amin + EPS && b.top < amax - EPS) c++;
  for (const x of a.bottoms) if (x > bmin + EPS && x < bmax - EPS) c++;
  if (b.top !== undefined && a.bottoms.some((x) => Math.abs(x - b.top!) < NEAR)) c += 10; // (nearly) overlapping verticals
  return c;
}

function assignTracks(runs: Run[]): number {
  const routed = runs.filter((r) => !isStraight(r));
  if (!routed.length) return 0;
  const pad = 4;
  const overlaps = (a: Run, b: Run) => {
    const [a0, a1] = span(a), [b0, b1] = span(b);
    return a0 <= b1 + pad && b0 <= a1 + pad;
  };
  // Preference weights: pref[i][j] > 0 means i wants to be above j.
  const n = routed.length;
  const pref: number[][] = Array.from({ length: n }, () => Array(n).fill(0));
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      if (!overlaps(routed[i], routed[j])) continue;
      const d = costAbove(routed[j], routed[i]) - costAbove(routed[i], routed[j]);
      pref[i][j] = d;
      pref[j][i] = -d;
    }
  // Order greedily by net preference (Eades-style), then stack.
  const remaining = new Set(routed.map((_, i) => i));
  const order: number[] = [];
  while (remaining.size) {
    let best = -1, bestScore = -Infinity;
    for (const i of remaining) {
      let sc = 0;
      for (const j of remaining) if (j !== i) sc += pref[i][j];
      // ties: leftmost first, for stable output
      sc -= span(routed[i])[0] * 1e-6;
      if (sc > bestScore) {
        bestScore = sc;
        best = i;
      }
    }
    remaining.delete(best);
    order.push(best);
  }
  let tracks = 0;
  const placed: number[] = [];
  for (const i of order) {
    let t = 0;
    for (const j of placed) if (overlaps(routed[i], routed[j])) t = Math.max(t, routed[j].track! + 1);
    routed[i].track = t;
    placed.push(i);
    tracks = Math.max(tracks, t + 1);
  }
  return tracks;
}

export interface Placement {
  nodes: PlacedNode[];
  wires: PlacedWire[];
  threads: PlacedThread[];
  width: number;
  height: number;
}

export function route<R>(
  s: Structure<R>,
  lg: LevelGraph,
  xr: XResult,
  threads: Thread[],
  o: RouteOptions,
  warnings: string[],
): Placement {
  const L = lg.numLevels;
  const elemOfNode = (n: NodeId) => `n:${n}`;

  // --- channels: index c+1 holds channel c (between level c and c+1); channel -1 is above level 0.
  const channels: Run[][] = Array.from({ length: L + 1 }, () => []);
  const ch = (c: number) => channels[c + 1];

  const grouped = new Map<string, { net: Net; level: number; top: number; bottoms: number[] }>();
  for (const lk of lg.links) {
    const k = `${lk.net.id}@${lk.level}`;
    if (!grouped.has(k)) grouped.set(k, { net: lk.net, level: lk.level, top: xr.pinX(lk.upper), bottoms: [] });
    grouped.get(k)!.bottoms.push(xr.pinX(lk.lower));
  }
  const runOf = new Map<string, Run>();
  for (const [k, g] of grouped) {
    const r: Run = { net: g.net, top: g.top, bottoms: g.bottoms };
    ch(g.level).push(r);
    runOf.set(k, r);
  }

  // Diagram extent, for side lanes.
  let minX = Infinity, maxX = -Infinity;
  for (const [e, x] of xr.left) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x + xr.width.get(e)!);
  }
  if (!isFinite(minX)) (minX = 0), (maxX = 0);
  const centerX = (minX + maxX) / 2;

  // Back edges: one side lane per back wire.
  interface BackRoute { net: Net; side: 'left' | 'right'; lane: number; srcRun: Run; sinkRuns: Map<number, Run>; top: number; bottom: number }
  const backs: BackRoute[] = [];
  for (const net of s.nets) {
    if (!net.back) continue;
    const ls = lg.levelOf.get(net.source.node)!;
    const sx = xr.portX.get(portKey(net.source))!;
    const sinkXs = net.sinks.map((k) => xr.portX.get(portKey(k))!);
    const side = (sx + sinkXs.reduce((a, b) => a + b, 0)) / (1 + sinkXs.length) >= centerX ? 'right' : 'left';
    const srcRun: Run = { net, top: sx, bottoms: [] };
    ch(ls).push(srcRun);
    const sinkRuns = new Map<number, Run>();
    net.sinks.forEach((k, i) => {
      const lt = lg.levelOf.get(k.node)!;
      if (!sinkRuns.has(lt)) {
        const r: Run = { net, bottoms: [] };
        sinkRuns.set(lt, r);
        ch(lt - 1).push(r);
      }
      sinkRuns.get(lt)!.bottoms.push(sinkXs[i]);
    });
    const tops = [...sinkRuns.keys()].map((lt) => lt - 1);
    backs.push({ net, side, lane: 0, srcRun, sinkRuns, top: Math.min(...tops), bottom: ls });
  }
  for (const side of ['left', 'right'] as const) {
    const bs = backs.filter((b) => b.side === side).sort((a, b) => a.bottom - a.top - (b.bottom - b.top));
    bs.forEach((b, i) => {
      b.lane = side === 'right' ? maxX + o.laneGap * (i + 1) : minX - o.laneGap * (i + 1);
      b.srcRun.side = b.lane;
      for (const r of b.sinkRuns.values()) r.side = b.lane;
    });
  }

  // --- tracks and channel heights
  const chHeight: number[] = channels.map((runs, i) => {
    const t = assignTracks(runs);
    const used = runs.length > 0;
    const isOuter = i === 0 || i === L; // above the first level / below the last
    if (isOuter && !used) return 0;
    return Math.max(isOuter ? o.trackGap * 2 : o.minChannel, (t + 1) * o.trackGap);
  });
  const chTracks = channels.map((runs) => Math.max(0, ...runs.map((r) => (r.track ?? -1) + 1)));

  // --- y positions
  const levelH: number[] = Array(L).fill(0);
  for (const e of lg.elems.values()) {
    if (!e.node) continue;
    const g = s.nodes.get(e.node)!.node;
    const h = g.height;
    levelH[e.level] = Math.max(levelH[e.level], h);
  }
  const bandTop: number[] = [];
  const chTop: number[] = Array(L + 1).fill(0);
  let y = 0;
  chTop[0] = y;
  y += chHeight[0];
  for (let l = 0; l < L; l++) {
    bandTop[l] = y;
    y += levelH[l];
    chTop[l + 1] = y;
    y += chHeight[l + 1];
  }
  const totalH = y;
  const chanTop = (c: number) => chTop[c + 1];
  const chanBot = (c: number) => chTop[c + 1] + chHeight[c + 1];
  const trackY = (c: number, t: number) => {
    const n = chTracks[c + 1];
    const h = chHeight[c + 1];
    return chanTop(c) + (h - (n - 1) * o.trackGap) / 2 + t * o.trackGap;
  };

  // --- nodes
  const nodes: PlacedNode[] = [];
  const nodeBox = new Map<NodeId, PlacedNode>();
  for (const id of s.nodeOrder) {
    const info = s.nodes.get(id)!;
    const e = elemOfNode(id);
    const l = lg.levelOf.get(id)!;
    const h = info.node.height;
    const top = bandTop[l] + (levelH[l] - h) / 2;
    const p: PlacedNode = {
      id,
      level: l,
      x: xr.left.get(e)!,
      y: top,
      width: xr.width.get(e)!,
      height: h,
      inputs: info.node.inputs.map((q) => ({ id: q.id, kind: q.kind, x: xr.portX.get(`${id}\u0000${q.id}`)!, y: top })),
      outputs: info.node.outputs.map((q) => ({ id: q.id, kind: q.kind, x: xr.portX.get(`${id}\u0000${q.id}`)!, y: top + h })),
      ...(info.cut ? { cut: info.cut } : {}),
    };
    nodes.push(p);
    nodeBox.set(id, p);
  }
  const portPoint = (n: NodeId, port: string, out: boolean): Point => {
    const p = nodeBox.get(n)!;
    const q = (out ? p.outputs : p.inputs).find((z) => z.id === port)!;
    return { x: q.x, y: q.y };
  };

  // --- wire geometry
  const wires: PlacedWire[] = [];
  const treeOf = new Map<string, Tree>();
  for (const net of s.nets) {
    const tree = new Tree();
    const src = portPoint(net.source.node, net.source.port, true);
    const ls = lg.levelOf.get(net.source.node)!;
    const sinkPts = net.sinks.map((k) => portPoint(k.node, k.port, false));

    const routeRun = (c: number, r: Run, entry: Point | null): Map<number, Point> => {
      // Returns, for each bottom x, the point at the channel bottom.
      const top = chanTop(c), bot = chanBot(c);
      const out = new Map<number, Point>();
      if (r.track === undefined) {
        // straight
        const p = { x: r.top!, y: top };
        if (entry) tree.seg(entry, p);
        for (const x of r.bottoms) {
          const q = { x, y: bot };
          tree.seg(p, q);
          out.set(x, q);
        }
        return out;
      }
      const ty = trackY(c, r.track);
      const xs = new Set<number>(r.bottoms);
      if (r.top !== undefined) xs.add(r.top);
      if (r.side !== undefined) xs.add(r.side);
      const sorted = [...xs].sort((a, b) => a - b);
      for (let i = 0; i + 1 < sorted.length; i++) tree.seg({ x: sorted[i], y: ty }, { x: sorted[i + 1], y: ty });
      if (r.top !== undefined) {
        const p = { x: r.top, y: top };
        if (entry) tree.seg(entry, p);
        tree.seg(p, { x: r.top, y: ty });
      }
      for (const x of r.bottoms) {
        const q = { x, y: bot };
        tree.seg({ x, y: ty }, q);
        out.set(x, q);
      }
      return out;
    };

    if (!net.back) {
      const deepest = Math.max(...net.sinks.map((k) => lg.levelOf.get(k.node)!));
      let entry: Point = src;
      for (let l = ls; l < deepest; l++) {
        const r = runOf.get(`${net.id}@${l}`)!;
        const bottoms = routeRun(l, r, entry);
        // sinks on level l+1
        net.sinks.forEach((k, i) => {
          if (lg.levelOf.get(k.node) !== l + 1) return;
          const b = bottoms.get(r.bottoms.find((x) => Math.abs(x - sinkPts[i].x) < 1e-6)!)!;
          tree.seg(b, sinkPts[i]);
        });
        // trunk continues through band l+1
        if (l + 1 < deepest) {
          const tx = xr.pinX({ elem: `t:${net.id}@${l + 1}` });
          const b = bottoms.get(r.bottoms.find((x) => Math.abs(x - tx) < 1e-6)!)!;
          const next = { x: tx, y: chanTop(l + 1) };
          tree.seg(b, next);
          entry = next;
        }
      }
    } else {
      const br = backs.find((b) => b.net === net)!;
      routeRun(ls, br.srcRun, src);
      const laneYs: number[] = [trackY(ls, br.srcRun.track!)];
      for (const [lt, r] of br.sinkRuns) {
        const bottoms = routeRun(lt - 1, r, null);
        laneYs.push(trackY(lt - 1, r.track!));
        net.sinks.forEach((k, i) => {
          if (lg.levelOf.get(k.node) !== lt) return;
          const b = bottoms.get(r.bottoms.find((x) => Math.abs(x - sinkPts[i].x) < 1e-6)!)!;
          tree.seg(b, sinkPts[i]);
        });
      }
      laneYs.sort((a, b) => a - b);
      for (let i = 0; i + 1 < laneYs.length; i++) tree.seg({ x: br.lane, y: laneYs[i] }, { x: br.lane, y: laneYs[i + 1] });
    }

    treeOf.set(portKey(net.source) + (net.back ? '\u0000back' : ''), tree);
    wires.push({
      id: net.id,
      source: net.source,
      sinks: net.sinks,
      kind: net.kind,
      back: net.back,
      ...(net.cutFrom ? { cutFrom: net.cutFrom } : {}),
      paths: sinkPts.map((p) => tree.path(src, p)),
      junctions: tree.junctions(),
    });
  }

  // --- threads
  const anchorPoint = (a: ThreadAnchor): { p: Point; dir?: number; node: NodeId } | undefined => {
    if ('port' in a) {
      const n = nodeBox.get(a.port.node);
      if (!n) return undefined;
      const qi = n.inputs.find((z) => z.id === a.port.port);
      if (qi) return { p: { x: qi.x, y: qi.y }, dir: -1, node: n.id };
      const qo = n.outputs.find((z) => z.id === a.port.port);
      return qo ? { p: { x: qo.x, y: qo.y }, dir: 1, node: n.id } : undefined;
    }
    const t = treeOf.get(portKey(a.wire)) ?? treeOf.get(portKey(a.wire) + '\u0000back');
    const src = nodeBox.get(a.wire.node)?.outputs.find((z) => z.id === a.wire.port);
    const p = t && src ? t.anchor({ x: src.x, y: src.y }) : undefined;
    return p ? { p, node: a.wire.node } : undefined; // leaves sideways
  };
  const STUB = 12, CLEAR = 14;
  const placedThreads: PlacedThread[] = [];
  for (const t of threads) {
    const from = anchorPoint(t.from), to = anchorPoint(t.to);
    if (!from || !to) {
      warnings.push(`thread ${t.id}: anchor not found`);
      continue;
    }
    const a = from.p, b = to.p;
    const a1 = from.dir ? { x: a.x, y: a.y + from.dir * STUB } : a;
    const b1 = to.dir ? { x: b.x, y: b.y + to.dir * STUB } : b;
    const hits = (n: PlacedNode, p: Point, q: Point) =>
      segmentHitsBox(p, q, { x0: n.x - 2, y0: n.y - 2, x1: n.x + n.width + 2, y1: n.y + n.height + 2 });
    const blocked = nodes.some((n) => hits(n, a1, b1));
    let path: Point[], labelAt: Point;
    if (!blocked) {
      path = [a, a1, b1, b];
      labelAt = { x: (a1.x + b1.x) / 2, y: (a1.y + b1.y) / 2 };
    } else {
      const y0 = Math.min(a1.y, b1.y), y1 = Math.max(a1.y, b1.y);
      const xa = Math.min(a.x, b.x), xb = Math.max(a.x, b.x);
      const inWay = nodes.filter(
        (n) => n.id === from.node || n.id === to.node || (n.y < y1 && n.y + n.height > y0 && n.x < xb && n.x + n.width > xa),
      );
      const clear = CLEAR + (t.label ? (t.label.length * o.labelCharWidth) / 2 + 6 : 0);
      const leftX = Math.min(...inWay.map((n) => n.x)) - clear;
      const rightX = Math.max(...inWay.map((n) => n.x + n.width)) + clear;
      const cost = (x: number) => Math.abs(x - a.x) + Math.abs(x - b.x);
      const X = cost(leftX) <= cost(rightX) ? leftX : rightX;
      path = [a, a1, { x: X, y: a1.y }, { x: X, y: b1.y }, b1, b];
      labelAt = { x: X, y: (a1.y + b1.y) / 2 };
    }
    path = simplify(path.filter((p, i) => i === 0 || Math.hypot(p.x - path[i - 1].x, p.y - path[i - 1].y) > 1e-6));
    if (t.label) labelAt = clearLabelSpot(path, labelAt, (t.label.length * o.labelCharWidth) / 2 + 6, nodes);
    placedThreads.push({ id: t.id, from: a, to: b, path, labelAt, label: t.label, kind: t.kind });
  }

  // --- normalise to a margin
  let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  const grow = (p: Point) => {
    bx0 = Math.min(bx0, p.x); by0 = Math.min(by0, p.y);
    bx1 = Math.max(bx1, p.x); by1 = Math.max(by1, p.y);
  };
  for (const n of nodes) {
    grow({ x: n.x, y: n.y });
    grow({ x: n.x + n.width, y: n.y + n.height });
  }
  for (const w of wires) for (const p of w.paths.flat()) grow(p);
  for (const t of placedThreads) {
    t.path.forEach(grow);
    if (t.label) {
      const w = (t.label.length * o.labelCharWidth) / 2 + 6;
      grow({ x: t.labelAt.x - w, y: t.labelAt.y - 10 });
      grow({ x: t.labelAt.x + w, y: t.labelAt.y + 10 });
    }
  }
  if (!isFinite(bx0)) (bx0 = 0), (by0 = 0), (bx1 = 0), (by1 = totalH);
  const dx = o.margin - bx0, dy = o.margin - by0;
  const mv = (p: Point) => {
    p.x += dx;
    p.y += dy;
  };
  for (const n of nodes) {
    n.x += dx;
    n.y += dy;
    n.inputs.forEach(mv);
    n.outputs.forEach(mv);
  }
  for (const w of wires) {
    w.paths.forEach((ps) => ps.forEach(mv));
    w.junctions.forEach(mv);
  }
  for (const t of placedThreads) {
    t.path.forEach(mv);
    t.from = t.path[0];
    t.to = t.path[t.path.length - 1];
    mv(t.labelAt);
  }
  return { nodes, wires, threads: placedThreads, width: bx1 - bx0 + 2 * o.margin, height: by1 - by0 + 2 * o.margin };
}

/** A wire as an undirected tree of axis-aligned segments between points. */
class Tree {
  private pts = new Map<string, { p: Point; nbrs: Set<string> }>();
  private key(p: Point) {
    return `${Math.round(p.x * 100)},${Math.round(p.y * 100)}`;
  }
  private add(p: Point) {
    const k = this.key(p);
    if (!this.pts.has(k)) this.pts.set(k, { p: { x: p.x, y: p.y }, nbrs: new Set() });
    return k;
  }
  seg(a: Point, b: Point) {
    const ka = this.add(a), kb = this.add(b);
    if (ka === kb) return;
    this.pts.get(ka)!.nbrs.add(kb);
    this.pts.get(kb)!.nbrs.add(ka);
  }
  path(from: Point, to: Point): Point[] {
    const s = this.key(from), t = this.key(to);
    const prev = new Map<string, string | null>([[s, null]]);
    const queue = [s];
    while (queue.length) {
      const k = queue.shift()!;
      if (k === t) break;
      for (const m of this.pts.get(k)?.nbrs ?? []) if (!prev.has(m)) prev.set(m, k), queue.push(m);
    }
    if (!prev.has(t)) return [from, to];
    const out: Point[] = [];
    for (let k: string | null = t; k !== null; k = prev.get(k)!) out.push({ ...this.pts.get(k)!.p });
    out.reverse();
    return simplify(out);
  }
  junctions(): Point[] {
    return [...this.pts.values()].filter((v) => v.nbrs.size >= 3).map((v) => ({ ...v.p }));
  }
  /** A point on the wire for threads to attach to: the middle of its first segment from the source. */
  anchor(source: Point): Point | undefined {
    const v = this.pts.get(this.key(source));
    if (!v || v.nbrs.size === 0) return undefined;
    const q = this.pts.get([...v.nbrs][0])!.p;
    return { x: (v.p.x + q.x) / 2, y: (v.p.y + q.y) / 2 };
  }
}

/**
 * The point on `path` nearest `want` where a label box (half-width hw,
 * half-height 10) touches no node; `want` itself if there is none.
 */
function clearLabelSpot(path: Point[], want: Point, hw: number, nodes: PlacedNode[]): Point {
  const clear = (c: Point) => !nodes.some((n) => c.x + hw > n.x && c.x - hw < n.x + n.width && c.y + 10 > n.y && c.y - 10 < n.y + n.height);
  let best: Point | undefined, bestD = Infinity;
  for (let i = 0; i + 1 < path.length; i++) {
    const p = path[i], q = path[i + 1], len = Math.hypot(q.x - p.x, q.y - p.y), steps = Math.max(1, Math.ceil(len / 4));
    for (let k = 0; k <= steps; k++) {
      const c = { x: p.x + ((q.x - p.x) * k) / steps, y: p.y + ((q.y - p.y) * k) / steps };
      const d = Math.hypot(c.x - want.x, c.y - want.y);
      if (d < bestD && clear(c)) [best, bestD] = [c, d];
    }
  }
  return best ?? want;
}

function segmentHitsBox(p: Point, q: Point, r: { x0: number; y0: number; x1: number; y1: number }): boolean {
  // Liang-Barsky clipping: does segment pq pass through the open rectangle?
  let t0 = 0, t1 = 1;
  const dx = q.x - p.x, dy = q.y - p.y;
  const edges: Array<[number, number]> = [[-dx, p.x - r.x0], [dx, r.x1 - p.x], [-dy, p.y - r.y0], [dy, r.y1 - p.y]];
  for (const [pp, qq] of edges) {
    if (Math.abs(pp) < 1e-12) {
      if (qq <= 0) return false;
    } else {
      const t = qq / pp;
      if (pp < 0) t0 = Math.max(t0, t);
      else t1 = Math.min(t1, t);
      if (t0 >= t1) return false;
    }
  }
  return t1 - t0 > 1e-6;
}

function simplify(ps: Point[]): Point[] {
  const out: Point[] = [];
  for (const p of ps) {
    out.push(p);
    while (out.length >= 3) {
      const [a, b, c] = out.slice(-3);
      const collinear = (Math.abs(a.x - b.x) < 1e-6 && Math.abs(b.x - c.x) < 1e-6) || (Math.abs(a.y - b.y) < 1e-6 && Math.abs(b.y - c.y) < 1e-6);
      if (!collinear) break;
      out.splice(out.length - 2, 1);
    }
  }
  return out;
}
