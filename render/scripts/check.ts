// Invariant checks over every example's layout.
import { examples } from '../src/examples/index.js';
import { layout, type LayoutOptions } from '../src/layout/index.js';
import { randomGraph } from '../src/examples/random.js';
import { DiagramError, parseDiagram } from '../src/dsl/index.js';

let failures = 0, checks = 0;
const fail = (ex: string, msg: string) => { failures++; console.log(`FAIL ${ex}: ${msg}`); };
const ok = (cond: boolean, ex: string, msg: string) => { checks++; if (!cond) fail(ex, msg); };

const fuzz = Array.from({ length: 30 }, (_, i) => ({ name: `random-${i}`, graph: randomGraph(1000 + i, 10 + (i % 6) * 8) }));

// ---------------------------------------------------------------------------
// Diagram syntax
// ---------------------------------------------------------------------------
const dslTexts: Record<string, string> = {
  chain: `xs "[1, 2, 3]"\nxs -> f -> sum`,
  ports: `add "+" (a b) -> (out)\npick (x y spare) -> (out)\nxs -> f, g\nf -> add.a\ng -> add.b\nadd -> pick.x\nxs -> pick.y :case`,
  barrier: [
    'src "items" -> (each)',
    'barrier j "all" {', "  a -> a'", "  b -> b'", '  -> c', '  unordered', '}',
    'src -> j.a', 'k "k" -> j.b', "j.a' -> use", "j.b' -> use", 'j.c -> other',
    'use.out ~~ wire j.c "same row"', 'order use < other',
    'cfg "config"', 'cfg -> use cut "cfg"', 'use -> loop -> use.back back',
  ].join('\n'),
  symbols: `j join\nc commute ""\nu uncollect "open"\ns (a b) -> (x y) { a -> y, b -> x }\n"o" -> j.outer\n"i" -> j.inner\nj -> c.outer\n"x" -> c.inner\nc.inner' -> "p"\nc.outer' -> "q"\n"l" -> u\nu.flow -> "f"\nu.el -> s.a\n"b" -> s.b\ns.x -> "x"\ns.y -> "y"`,
  crossing: [
    'barrier stop "stop" (f:flow v c:case) -> (v2 c2:case f2:flow) { f -> f2, v -> v2, c -> c2 }',
    'barrier race "race" (f1:flow v1 f2:flow v2) -> (f:flow w1 c1:case w2 c2:case) { f1 -> c1, v1 -> w1, f2 -> c2, v2 -> w2 }',
    'barrier k "collect" (f:flow v c:case) -> (list c2:case) { f -> list, v -> list, c -> c2 }',
    'barrier stop2 "stop" (f:flow v c:case) -> (v2 c2:case f2:flow) { f -> f2, v -> v2, c -> c2 }',
    'kk collect { c:case -> c2:case }', 'stop2.f2 -> kk.flow', '"m" -> kk.el', '"n" -> kk.c', 'kk.out -> "o"', 'kk.c2 -> "p"', '"q" -> stop2.f', '"r" -> stop2.v', '"t" -> stop2.c', 'stop2.v2 -> "u"', 'stop2.c2 -> "w"',
    '"a" -> stop.f', '"b" -> stop.v', '"c" -> stop.c', 'stop.v2 -> "d"', 'stop.c2 -> "e"', 'stop.f2 -> k.f', '"g" -> k.v', '"h" -> k.c', 'k.list -> "i"', 'k.c2 -> "j"',
    '"f1" -> race.f1', '"v1" -> race.v1', '"f2" -> race.f2', '"v2" -> race.v2', 'race.f -> "f"', 'race.w1 -> "w1"', 'race.c1 -> "c1"', 'race.w2 -> "w2"', 'race.c2 -> "c2"',
  ].join('\n'),
  labels: `j "join" (o:flow i:flow) -> (f:flow)\n"outer" -> j.o\n"inner" -> j.i\nj -> "combined"\n"value" -> "value"\nj -> ~"free"`,
};
const dsl = Object.entries(dslTexts).map(([name, text]) => ({ name: `dsl-${name}`, graph: parseDiagram(text).graph }));
{
  const T = 'dsl';
  const g = (k: string) => dsl.find((d) => d.name === `dsl-${k}`)!.graph;
  const node = (k: string, id: string) => g(k).nodes.find((n) => n.id === id)!;
  const ids = (ps: { id: string }[]) => ps.map((p) => p.id).join(' ');
  ok(g('chain').nodes.length === 3 && g('chain').edges.length === 2, T, 'chain: 3 nodes, 2 wires');
  ok(ids(node('ports', 'pick').inputs) === 'x y spare', T, 'declared ports keep their order, including the empty one');
  ok(ids(node('ports', 'f').inputs) === 'in' && ids(node('ports', 'xs').outputs) === 'out', T, 'ports made on mention');
  ok(g('ports').edges.filter((e) => e.from.node === 'xs').length === 3, T, 'fan-out');
  ok(node('ports', 'xs').outputs[0].kind?.split(' ')[0] === 'case', T, ':case sets the wire kind');
  ok(ids(node('barrier', 'use').inputs) === 'in in2 in3 back', T, 'unnamed sinks get fresh inputs in order');
  const j = node('barrier', 'j');
  ok(j.type === 'elastic' && j.orderedPorts === false && j.outputs.some((p) => p.id === 'c' && p.column === 'c2') && j.inputs.length === 2, T, 'barrier columns');
  const ge = g('barrier');
  ok(ge.edges.some((e) => e.cut === 'cfg') && ge.edges.some((e) => e.back), T, 'cut and back options');
  ok(ge.threads!.length === 1 && 'wire' in ge.threads![0].to && ge.threads![0].label === 'same row', T, 'thread to a wire');
  ok(ge.constraints!.length === 1, T, 'order');
  ok(node('barrier', 'k').type === 'fixed' && ge.nodes.indexOf(node('barrier', 'k')) < ge.nodes.indexOf(node('barrier', 'use')), T, 'node order follows the text');
  const lb = g('labels');
  const lab = (text: string, pin?: string) => lb.nodes.filter((n) => n.type === 'fixed' && n.pin === pin && n.render({ id: '', level: 0, x: 0, y: 0, width: 0, height: 0, inputs: [], outputs: [] }).includes(`>${text}<`));
  ok(lab('outer', 'top').length === 1 && lab('combined', 'bottom').length === 1 && lab('free').length === 1, T, 'labels: pinned by default, ~ unpinned');
  ok(lab('value', 'top').length === 1 && lab('value', 'bottom').length === 1, T, 'labels: each mention is its own label');
  ok(lb.edges.every((e) => e.cut === false), T, 'labels: wires to and from labels are never cut automatically');
  ok(lab('outer', 'top')[0].outputs[0].kind?.split(' ')[0] === 'flow', T, 'labels: a source label takes the kind of the port it feeds');
  const sym = (id: string) => node('symbols', id) as import('../src/model.js').FixedNode<string>;
  const svgOf = (id: string) => sym(id).render({ id, level: 0, x: 0, y: 0, width: sym(id).width, height: sym(id).height, inputs: sym(id).inputs.map((p) => ({ ...p, y: 0 })), outputs: sym(id).outputs.map((p) => ({ ...p, y: sym(id).height })) });
  ok(ids(sym('j').inputs) === 'outer inner' && ids(sym('j').outputs) === 'out' && sym('j').outputs[0].kind?.split(' ')[0] === 'flow', T, 'join preset ports');
  ok(ids(sym('c').outputs) === "inner' outer'", T, 'commute preset ports');
  ok(ids(sym('u').outputs) === 'flow el' && sym('u').outputs[0].kind?.split(' ')[0] === 'flow', T, 'uncollect preset ports');
  ok(svgOf('j').includes('>join<') && !svgOf('c').includes('symbol-label') && svgOf('u').includes('>open<'), T, 'symbol labels: preset name by default, "" hides, a string replaces');
  ok((svgOf('s').match(/<path/g) ?? []).length === 4 && !svgOf('s').includes('symbol-label'), T, 'declared links: two halves per link, no label unless given');
  const bar = (id: string) => node('crossing', id) as import('../src/model.js').ElasticNode<string>;
  const colOf = (id: string, port: string) => [...bar(id).inputs, ...bar(id).outputs].find((p) => p.id === port)!.column;
  const stop = node('crossing', 'stop') as import('../src/model.js').FixedNode<string>;
  const px = (p: string) => [...stop.inputs, ...stop.outputs].find((q) => q.id === p)!.x;
  ok(stop.type === 'fixed' && px('v') === px('v2') && px('c') === px('c2') && px('f') < px('v') && px('f2') > px('c2'), T, 'stop: drawn as a diagonal; value and case straight, flow crosses');
  ok(Math.abs(px('f2') - px('f') - (stop.height - 12)) < 0.01, T, 'stop: the diagonal is at 45 degrees');
  const kk = node('crossing', 'kk') as import('../src/model.js').FixedNode<string>;
  ok(kk.type === 'fixed' && kk.inputs.map((p) => p.id).join(' ') === 'flow el c' && kk.outputs.map((p) => p.id).join(' ') === 'out c2', T, 'collect with a case passing through');
  const kx = (p: string) => [...kk.inputs, ...kk.outputs].find((q) => q.id === p)!.x;
  ok(kx('flow') < kx('el') && kx('el') === kx('out') && kx('c') === kx('c2') && kx('c') > kx('el'), T, 'collect: flow at the side, value through the middle, case beside it');
  ok(colOf('race', 'v1') === colOf('race', 'w1') && colOf('race', 'v2') === colOf('race', 'w2') && colOf('race', 'f1') === undefined, T, 'race: values straight, flows cross into cases');
  ok(colOf('k', 'c') === colOf('k', 'c2') && colOf('k', 'f') === undefined && colOf('k', 'v') === undefined, T, 'collect barrier: merged links are not columns');
  ok(bar('race').height > 6 && bar('race').links!.length === 4, T, 'crossing barrier is taller and keeps its links');
  // identity colours
  const tag = (k: string, id: string, port: string) => {
    const n = node(k, id);
    return [...n.inputs, ...n.outputs].find((p) => p.id === port)!.kind?.split(' ')[1];
  };
  ok(tag('symbols', 'j', 'outer') === tag('symbols', 'j', 'inner') && tag('symbols', 'j', 'out') === tag('symbols', 'j', 'outer'), T, 'colour: a join makes its flows one');
  ok(tag('symbols', 'c', 'outer') !== tag('symbols', 'c', 'inner') && tag('symbols', 'c', "outer'") === tag('symbols', 'c', 'outer'), T, 'colour: a commute keeps its flows apart');
  ok(tag('symbols', 'u', 'flow') !== tag('symbols', 'j', 'out') && tag('symbols', 'u', 'flow') !== tag('symbols', 'c', 'inner'), T, 'colour: an uncollect opens a new flow');
  ok(tag('crossing', 'race', 'f1') === tag('crossing', 'race', 'c1') && tag('crossing', 'race', 'f1') !== tag('crossing', 'race', 'f2') && tag('crossing', 'race', 'f') !== tag('crossing', 'race', 'f1'), T, 'colour: a race keeps each flow into its case; the merged flow is new');
  ok(tag('crossing', 'stop', 'f') === tag('crossing', 'stop', 'f2') && tag('crossing', 'stop', 'c') !== tag('crossing', 'stop', 'f'), T, 'colour: the stop keeps its flow and case');
  ok(/^c\d$/.test(tag('symbols', 'j', 'out')!), T, 'colour: tags c1..c8');
  // a case sits next to its value: tight inside the pair, looser between pairs
  {
    const lay = layout(g('crossing'), { autoCut: false });
    const race = lay.nodes.find((n) => n.id === 'race')!;
    const ox = (p: string) => race.outputs.find((q) => q.id === p)!.x;
    ok(Math.abs(ox('c1') - ox('w1') - 34) < 0.01 && Math.abs(ox('c2') - ox('w2') - 34) < 0.01, T, 'race: each case sits exactly the group gap right of its value');
    ok(ox('w2') - ox('c1') >= 1.5 * 34 - 0.01, T, 'race: pairs at least 1.5 x the group gap apart');
  }
  const errs: Array<[string, number, RegExp]> = [
    ['a -> b\nc -> b.in', 2, /already has a wire/],
    ['a -> b sideways', 1, /unknown wire option/],
    ['barrier j {\n  x -> y', 1, /no closing/],
    ['barrier j {\n  x -> y\n}\na -> j.z', 4, /no input z/],
    ['f (a) -> (b c)\nf -> g', 2, /several outputs/],
    ['f "one"\nf "two" -> g', 2, /already has the label/],
    ['f\nf', 2, /declared twice/],
    ['a ~~ b', 1, /no node a/],
    ['a "unclosed', 1, /unclosed string/],
    ['a -> "mid" -> b', 1, /only start or end/],
    ['j join\nx -> j.side', 2, /symbol j has no input side/],
    ['s (a) -> (b) { a -> c }', 1, /no output c to link to/],
    ['barrier b (a) -> (x) { q -> x }', 1, /no input q to link from/],
    ['j join { a -> b }', 1, /only uncollect and collect/],
  ];
  for (const [text, line, re] of errs) {
    let e: unknown;
    try { parseDiagram(text); } catch (x) { e = x; }
    ok(e instanceof DiagramError && e.line === line && re.test(e.message), T, `error for ${JSON.stringify(text)}: got ${e instanceof Error ? e.message : 'none'}`);
  }
}

for (const ex of [...examples, ...dsl, ...fuzz]) {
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
  // pinned nodes sit on the first / last level
  const lastLevel = Math.max(...lay.nodes.map((n) => n.level));
  for (const n of g.nodes)
    if (n.pin) ok(byId.get(n.id)!.level === (n.pin === 'top' ? 0 : lastLevel), ex.name, `${n.id} not pinned to the ${n.pin}`);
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
