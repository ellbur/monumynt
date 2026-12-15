// Random programs: the compiled JavaScript must agree with the reference
// interpreter on every one. The interpreter places nothing and shares
// nothing, so any mistake in where the compiler puts a statement, or in how
// it splits a loop into passes, shows up as a different answer (or as code
// that does not run).
//
// Programs are built as plain data, one random node at a time, keeping a
// node only if the program is still well formed. Seeded, so a failure names
// the seed that reproduces it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze, check, compile, inputRefs, interpret, type Node, type Program, type Ref } from '../src/index.js';
import { externs } from '../src/examples.js';
import { run } from '../src/run.js';

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A value wire and how many lists deep its type is: 0 a number, 1 a list of numbers, ... */
interface Typed {
  ref: Ref;
  depth: number;
}

const inputs = { xs: [1, 2, 3], ys: [4, 5], grid: [[1, 2], [3], [], [4, 5, 6]], k: 10 };

function randomProgram(seed: number, size: number): Program {
  const rand = rng(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
  const out = (node: string, port = 'out'): Ref => ({ node, port });

  const nodes: Node[] = [
    { id: 'xs', kind: 'input', name: 'xs' },
    { id: 'ys', kind: 'input', name: 'ys' },
    { id: 'grid', kind: 'input', name: 'grid' },
    { id: 'k', kind: 'input', name: 'k' },
  ];
  const values: Typed[] = [{ ref: out('xs'), depth: 1 }, { ref: out('ys'), depth: 1 }, { ref: out('grid'), depth: 2 }, { ref: out('k'), depth: 0 }];
  const flows: Ref[] = [];
  const of = (depth: (d: number) => boolean) => values.filter((v) => depth(v.depth));

  const isPrefix = (x: string[], y: string[]) => x.length <= y.length && x.every((f, i) => f === y[i]);
  const related = (x: string[], y: string[]) => isPrefix(x, y) || isPrefix(y, x);
  /** Mostly the newest few, so programs grow on from what was just made instead of starting over. */
  const recent = <T>(xs: T[]): T => (rand() < 0.6 ? pick(xs.slice(-4)) : pick(xs));

  for (let i = 0; nodes.length < size + 4 && i < size * 20; i++) {
    const id = `n${nodes.length}`;
    const a = analyze({ name: 'p', nodes, outputs: [] });
    let node!: Node, made: Typed | undefined, flow: Ref | undefined;
    const numbers = of((d) => d === 0), lists = of((d) => d >= 1);
    switch (pick(['op', 'op', 'op', 'uncollect', 'uncollect', 'uncollect', 'collect', 'collect', 'collect', 'collect', 'join', 'join', 'sum', 'sum', 'length'])) {
      case 'op': {
        const left = recent(numbers);
        const right = recent(numbers.filter((v) => related(a.stack(v.ref), a.stack(left.ref))));
        node = { id, kind: 'op', op: { kind: 'binary', operator: pick(['+', '-', '*'] as const) }, args: rand() < 0.5 ? [left.ref, right.ref] : [right.ref, left.ref] };
        made = { ref: out(id), depth: 0 };
        break;
      }
      case 'uncollect': {
        const source = recent(lists);
        const around = flows.filter((f) => related(a.flowWire(f).stack, a.stack(source.ref)));
        node = { id, kind: 'uncollect', flow: 'list', source: source.ref, ...(around.length && rand() < 0.4 ? { within: recent(around) } : {}) };
        made = { ref: out(id, 'el'), depth: source.depth - 1 };
        flow = out(id, 'flow');
        break;
      }
      case 'collect': {
        if (!flows.length) continue;
        const f = recent(flows), stack = a.flowWire(f).stack;
        const inside = values.filter((v) => isPrefix(a.stack(v.ref), stack));
        const deepest = inside.filter((v) => a.stack(v.ref).length === stack.length);
        const value = deepest.length && rand() < 0.8 ? recent(deepest) : recent(inside);
        node = { id, kind: 'collect', how: 'list', flow: f, value: value.ref };
        made = { ref: out(id), depth: value.depth + 1 };
        break;
      }
      case 'join': {
        const inner = flows.filter((f) => a.flowWire(f).outside > 0);
        if (!inner.length) continue;
        const f = recent(inner), wire = a.flowWire(f);
        const outer = flows.filter((g) => a.flowWire(g).stack.length === wire.outside && isPrefix(a.flowWire(g).stack, wire.stack));
        if (!outer.length) continue;
        node = { id, kind: 'join', outer: pick(outer), inner: f };
        flow = out(id);
        break;
      }
      case 'sum': {
        node = { id, kind: 'op', op: { kind: 'call', fn: 'sum' }, args: [recent(of((d) => d === 1)).ref] };
        made = { ref: out(id), depth: 0 };
        break;
      }
      case 'length':
        node = { id, kind: 'op', op: { kind: 'field', name: 'length' }, args: [recent(lists).ref] };
        made = { ref: out(id), depth: 0 };
        break;
    }
    assert.deepEqual(check({ name: 'p', nodes: [...nodes, node], outputs: [] }), [], `seed ${seed}: the generator made an ill-formed program`);
    nodes.push(node);
    if (made) values.push(made);
    if (flow) flows.push(flow);
  }

  // Outputs: the values outside every flow that have the most behind them.
  const a = analyze({ name: 'p', nodes, outputs: [] });
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const behind = (r: Ref, seen = new Set<string>()): Set<string> => {
    if (seen.has(r.node)) return seen;
    seen.add(r.node);
    for (const i of inputRefs(byId.get(r.node)!)) behind(i.ref, seen);
    return seen;
  };
  const outside = values
    .filter((v) => a.stack(v.ref).length === 0)
    .map((v) => ({ v, weight: behind(v.ref).size }))
    .sort((x, y) => y.weight - x.weight);
  const count = 1 + Math.floor(rand() * 3);
  return { name: 'p', nodes, outputs: outside.slice(0, count).map(({ v }, i) => ({ name: `out${i + 1}`, value: v.ref })) };
}

test('600 random programs: compiled code agrees with the interpreter', () => {
  let loops = 0, passes = 0, nested = 0;
  for (let seed = 1; seed <= 600; seed++) {
    const program = randomProgram(seed, 6 + (seed % 20));
    const meaning = interpret(program, inputs, externs);
    const expected = program.outputs.length === 1 ? meaning[program.outputs[0].name] : meaning;
    let source = '';
    try {
      source = compile(program);
      assert.deepEqual(run(program, inputs, externs), expected);
    } catch (e) {
      throw new Error(`seed ${seed}: ${(e as Error).message}\n${source}\n${JSON.stringify(program)}`);
    }
    if (process.env.SHOW === String(seed)) console.log(source);
    loops += source.split('for (').length - 1;
    // the same loop header twice at the same indent: a flow walked in more than one pass
    const headers = source.split('\n').filter((l) => l.trim().startsWith('for ('));
    if (new Set(headers).size < headers.length) passes++;
    if (headers.some((l) => l.startsWith('    '))) nested++;
  }
  if (process.env.STATS) console.log({ loops, passes, nested });
  // The sample has to exercise what it claims to: plenty of loops, nested loops, and loops split into passes.
  assert.ok(loops > 600, `only ${loops} loops`);
  assert.ok(nested > 80, `only ${nested} programs with a loop inside a loop`);
  assert.ok(passes > 40, `only ${passes} programs with a flow walked in more than one pass`);
});
