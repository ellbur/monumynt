// Invariant checks over every example's layout.
import { examples } from '../src/examples/index.js';
import { layout, type LayoutOptions } from '../src/layout/index.js';
import { randomGraph } from '../src/examples/random.js';

let failures = 0, checks = 0;
const fail = (ex: string, msg: string) => { failures++; console.log(`FAIL ${ex}: ${msg}`); };
const ok = (cond: boolean, ex: string, msg: string) => { checks++; if (!cond) fail(ex, msg); };

const fuzz = Array.from({ length: 30 }, (_, i) => ({ name: `random-${i}`, graph: randomGraph(1000 + i, 10 + (i % 6) * 8) }));
for (const ex of [...examples, ...fuzz]) {
  const t0 = performance.now();
  const g = ex.graph;
  const lay = layout(g, (ex as { options?: Partial<LayoutOptions> }).options);
  const byId = new Map(lay.nodes.map((n) => [n.id, n]));
  // forward edges go down a level
  for (const e of g.edges) {
    if (e.back) continue;
    ok(byId.get(e.to.node)!.level > byId.get(e.from.node)!.level, ex.name, `edge ${e.from.node}->${e.to.node} not downward`);
  }
  // nodes on a level do not overlap
  const levels = new Map<number, typeof lay.nodes>();
  for (const n of lay.nodes) { if (!levels.has(n.level)) levels.set(n.level, []); levels.get(n.level)!.push(n); }
  for (const [l, ns] of levels) {
    ns.sort((a, b) => a.x - b.x);
    for (let i = 0; i + 1 < ns.length; i++) ok(ns[i].x + ns[i].width <= ns[i + 1].x + 0.5, ex.name, `overlap on level ${l}: ${ns[i].id} / ${ns[i + 1].id}`);
  }
  // node ordering constraints hold where both share a level
  for (const c of g.constraints ?? []) {
    if (!('node' in c.left) || !('node' in c.right)) continue;
    const a = byId.get(c.left.node)!, b = byId.get(c.right.node)!;
    if (a.level === b.level) ok(a.x < b.x, ex.name, `${a.id} should be left of ${b.id}`);
  }
  // barrier port orders hold; ports sharing a column share x
  for (const n of g.nodes) {
    if (n.type !== 'elastic') continue;
    const p = byId.get(n.id)!;
    const xOf = (id: string) => [...p.inputs, ...p.outputs].find((q) => q.id === id)!.x;
    const pairs: Array<[string, string]> = [...(n.order ?? [])];
    if (n.orderedPorts !== false) for (const list of [n.inputs, n.outputs]) for (let i = 0; i + 1 < list.length; i++) pairs.push([list[i].id, list[i + 1].id]);
    for (const [a, b] of pairs) ok(xOf(a) < xOf(b), ex.name, `${n.id}: port ${a} should be left of ${b}`);
    for (const i of n.inputs) for (const o of n.outputs) if (i.column && i.column === o.column) ok(Math.abs(xOf(i.id) - xOf(o.id)) < 0.01, ex.name, `${n.id}: column ${i.column} not aligned`);
    for (const q of [...p.inputs, ...p.outputs]) ok(q.x > p.x && q.x < p.x + p.width, ex.name, `${n.id}: port ${q.id} off the barrier`);
  }
  // every wire path starts at its source port and ends at its sink port
  for (const w of lay.wires) {
    const s = byId.get(w.source.node)!.outputs.find((q) => q.id === w.source.port)!;
    w.paths.forEach((path, i) => {
      const k = w.sinks[i];
      const t = byId.get(k.node)!.inputs.find((q) => q.id === k.port)!;
      const a = path[0], b = path[path.length - 1];
      ok(Math.hypot(a.x - s.x, a.y - s.y) < 0.01 && Math.hypot(b.x - t.x, b.y - t.y) < 0.01, ex.name, `wire ${w.id} path ${i} endpoints wrong`);
      for (let j = 0; j + 1 < path.length; j++) {
        const axis = Math.abs(path[j].x - path[j + 1].x) < 0.6 || Math.abs(path[j].y - path[j + 1].y) < 0.01;
        ok(axis, ex.name, `wire ${w.id} has a diagonal segment`);
      }
    });
  }
  ok(lay.threads.length === (g.threads ?? []).length, ex.name, 'threads missing');
  // cuts: one source stub per cut port, one level below it; one sink stub per cut edge, one level above its sink
  for (const e of g.edges) {
    if (!e.cut) continue;
    const srcLevel = byId.get(e.from.node)!.level;
    const sStub = lay.nodes.find((n) => n.cut?.end === 'source' && n.cut.wire.node === e.from.node && n.cut.wire.port === e.from.port);
    ok(!!sStub && sStub.level === srcLevel + 1, ex.name, `source stub for ${e.from.node}.${e.from.port} missing or misplaced`);
    const tw = lay.wires.find((w) => w.cutFrom?.node === e.from.node && w.cutFrom.port === e.from.port && w.sinks.some((k) => k.node === e.to.node && k.port === e.to.port));
    const tStub = tw && byId.get(tw.source.node);
    ok(!!tStub?.cut && tStub.level === byId.get(e.to.node)!.level - 1 && tStub.cut.label === sStub?.cut?.label, ex.name, `sink stub for edge to ${e.to.node}.${e.to.port} missing or misplaced`);
  }
  // automatic cuts: a source stub one level below the source, sink stubs one level above each sink, same label
  for (const c of lay.autoCuts) {
    const srcLevel = byId.get(c.from.node)!.level;
    ok(lay.nodes.some((n) => n.cut?.end === 'source' && n.cut.label === c.label && n.level === srcLevel + 1), ex.name, `auto cut ${c.label}: source stub`);
    for (const t of c.to) {
      const w = lay.wires.find((w) => w.cutFrom && w.sinks.some((k) => k.node === t.node && k.port === t.port) && byId.get(w.source.node)!.cut?.label === c.label);
      ok(!!w && byId.get(w.source.node)!.level === byId.get(t.node)!.level - 1, ex.name, `auto cut ${c.label}: sink stub for ${t.node}.${t.port}`);
    }
    // the cut edges no longer appear as direct wires
    ok(!lay.wires.some((w) => !w.cutFrom && w.source.node === c.from.node && w.source.port === c.from.port && w.sinks.some((k) => c.to.some((t) => t.node === k.node && t.port === k.port))), ex.name, `auto cut ${c.label}: cut sink still wired directly`);
  }
  const stubs = new Set(lay.nodes.filter((n) => n.cut).map((n) => n.id));
  for (const w of lay.wires) ok(!w.sinks.some((k) => stubs.has(k.node)) || w.paths.length === w.sinks.length, ex.name, 'stub wire paths');
  const ms = performance.now() - t0;
  if (ms > 500) console.log(`slow: ${ex.name} ${ms.toFixed(0)}ms (${g.nodes.length} nodes)`);
}
console.log(`${checks - failures}/${checks} checks passed`);
if (failures) process.exit(1);
