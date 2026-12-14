// Measures a finished layout from its geometry (what the reader sees),
// independent of the layout's own internal counts.
import type { LayoutResult, Point } from '../src/model.js';

type Seg = { a: Point; b: Point; wire: string };

function segments(lay: LayoutResult): Seg[] {
  const seen = new Set<string>();
  const out: Seg[] = [];
  for (const w of lay.wires)
    for (const path of w.paths)
      for (let i = 0; i + 1 < path.length; i++) {
        const a = path[i], b = path[i + 1];
        const k = [a.x, a.y, b.x, b.y].map((v) => Math.round(v)).join(',');
        if (seen.has(k + w.id)) continue;
        seen.add(k + w.id);
        out.push({ a, b, wire: w.id });
      }
  return out;
}

export function metrics(lay: LayoutResult) {
  const segs = segments(lay);
  // Wire ink: total length of distinct segments (shared trunk stretches count once).
  const ink = segs.reduce((acc, s) => acc + Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y), 0);
  // Crossings: a horizontal piece of one wire properly crossing a vertical piece of another.
  const H = segs.filter((s) => Math.abs(s.a.y - s.b.y) < 0.01 && Math.abs(s.a.x - s.b.x) > 0.01);
  const V = segs.filter((s) => Math.abs(s.a.x - s.b.x) < 0.6 && Math.abs(s.a.y - s.b.y) > 0.01);
  let crossings = 0;
  for (const h of H) {
    const x0 = Math.min(h.a.x, h.b.x), x1 = Math.max(h.a.x, h.b.x), y = h.a.y;
    for (const v of V) {
      if (v.wire === h.wire) continue;
      const y0 = Math.min(v.a.y, v.b.y), y1 = Math.max(v.a.y, v.b.y), x = v.a.x;
      if (x > x0 + 0.5 && x < x1 - 0.5 && y > y0 + 0.5 && y < y1 - 0.5) crossings++;
    }
  }
  return { crossings, ink: Math.round(ink), area: Math.round((lay.width * lay.height) / 1000), cuts: lay.autoCuts.length };
}
