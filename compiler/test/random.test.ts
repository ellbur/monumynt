// Random programs: the compiled JavaScript must agree with the reference
// interpreter on every one. The interpreter places nothing and shares
// nothing, so any mistake in where the compiler puts a statement, or in how
// it gives a flow a second pass, shows up as a different answer (or as code
// that does not run).
//
// Each program is also run with every arithmetic node counting its calls.
// No node may run more often than its place in the diagram says: once per
// step of the flows it is inside. That is what catches a second pass
// working a value out again instead of reading what the first pass saved.
//
// Programs are built as plain data, one random node at a time, keeping a
// node only if the program is still well formed. Seeded, so a failure names
// the seed that reproduces it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyze, check, compile, compileDetails, inputRefs, interpret, interpretIL, lower, toIL, type Node, type Program, type Ref } from '../src/index.js';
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

const inputs = { xs: [1, 2, 3], ys: [4, 5], grid: [[1, 2], [3], [], [4, 5, 6]], k: 10, none: [] };

function randomProgram(seed: number, size: number): Program {
  const rand = rng(seed);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
  const out = (node: string, port = 'out'): Ref => ({ node, port });

  const nodes: Node[] = [
    { id: 'xs', kind: 'input', name: 'xs' },
    { id: 'ys', kind: 'input', name: 'ys' },
    { id: 'grid', kind: 'input', name: 'grid' },
    { id: 'k', kind: 'input', name: 'k' },
    { id: 'none', kind: 'input', name: 'none' }, // an empty list: loops over it take no steps
  ];
  const values: Typed[] = [{ ref: out('xs'), depth: 1 }, { ref: out('ys'), depth: 1 }, { ref: out('grid'), depth: 2 }, { ref: out('k'), depth: 0 }, { ref: out('none'), depth: 1 }];
  const flows: Ref[] = [];
  const of = (depth: (d: number) => boolean) => values.filter((v) => depth(v.depth));

  const isPrefix = (x: string[], y: string[]) => x.length <= y.length && x.every((f, i) => f === y[i]);
  const related = (x: string[], y: string[]) => isPrefix(x, y) || isPrefix(y, x);
  /** Mostly the newest few, so programs grow on from what was just made instead of starting over. */
  const recent = <T>(xs: T[]): T => (rand() < 0.6 ? pick(xs.slice(-4)) : pick(xs));

  for (let i = 0; nodes.length < size + 5 && i < size * 20; i++) {
    const id = `n${nodes.length}`;
    const a = analyze({ name: 'p', nodes, outputs: [] });
    let node!: Node, made: Typed | undefined, flow: Ref | undefined;
    const before: Array<{ node: Node; made: Typed }> = [];
    const numbers = of((d) => d === 0), lists = of((d) => d >= 1);
    switch (pick(['op', 'op', 'op', 'uncollect', 'uncollect', 'uncollect', 'collect', 'collect', 'collect', 'collect', 'join', 'join', 'sum', 'sum', 'length', 'feedback'])) {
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
        node = { id, kind: 'op', op: { kind: 'sum' }, args: [recent(of((d) => d === 1)).ref] };
        made = { ref: out(id), depth: 0 };
        break;
      }
      case 'feedback': {
        // A value of the flow that needs the whole flow first: something made per step is
        // collected and summed, and the sum is combined with a per-step value again. This is
        // the shape where a second pass wants values the first pass worked out.
        if (!flows.length) continue;
        const f = recent(flows), stack = a.flowWire(f).stack;
        const here = numbers.filter((v) => a.stack(v.ref).length === stack.length && isPrefix(a.stack(v.ref), stack));
        if (!here.length) continue;
        const operator = () => pick(['+', '-', '*'] as const);
        const step: Node = { id: `${id}a`, kind: 'op', op: { kind: 'binary', operator: operator() }, args: [recent(here).ref, recent(here).ref] };
        const list: Node = { id: `${id}b`, kind: 'collect', how: 'list', flow: f, value: out(step.id) };
        const total: Node = { id: `${id}c`, kind: 'op', op: { kind: 'sum' }, args: [out(list.id)] };
        before.push({ node: step, made: { ref: out(step.id), depth: 0 } }, { node: list, made: { ref: out(list.id), depth: 1 } }, { node: total, made: { ref: out(total.id), depth: 0 } });
        node = { id, kind: 'op', op: { kind: 'binary', operator: operator() }, args: [rand() < 0.5 ? out(step.id) : recent(here).ref, out(total.id)] };
        made = { ref: out(id), depth: 0 };
        break;
      }
      case 'length':
        node = { id, kind: 'op', op: { kind: 'field', name: 'length' }, args: [recent(lists).ref] };
        made = { ref: out(id), depth: 0 };
        break;
    }
    assert.deepEqual(check({ name: 'p', nodes: [...nodes, ...before.map((x) => x.node), node], outputs: [] }), [], `seed ${seed}: the generator made an ill-formed program`);
    nodes.push(...before.map((x) => x.node), node);
    values.push(...before.map((x) => x.made));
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

/** The same program with each arithmetic node turned into a call `tick.<id>(a, b)`, so runs can be counted. */
function counting(program: Program): Program {
  return { ...program, nodes: program.nodes.map((n) => (n.kind === 'op' && n.op.kind === 'binary' ? { ...n, op: { kind: 'call', fn: `tick.${n.id}` } } : n)) };
}

/** Functions for `counting`, and the tally they keep. */
function ticker(program: Program) {
  const count = new Map<string, number>();
  const tick: Record<string, (a: number, b: number) => number> = {};
  for (const n of program.nodes) {
    if (n.kind !== 'op' || n.op.kind !== 'binary') continue;
    const operator = n.op.operator;
    tick[n.id] = (a, b) => {
      count.set(n.id, (count.get(n.id) ?? 0) + 1);
      return operator === '+' ? a + b : operator === '-' ? a - b : a * b;
    };
  }
  return { tick, count };
}

/**
 * How many steps each arithmetic node's flows take together: found by
 * asking the interpreter for a list with one entry per step.
 */
function steps(program: Program): Map<string, number> {
  const a = analyze(program);
  const nodes: Node[] = [...program.nodes, { id: 'one', kind: 'const', value: 1 }];
  const outputs: Program['outputs'] = [];
  const result = new Map<string, number>();
  const outputOf = new Map<string, string>();
  for (const n of program.nodes) {
    if (n.kind !== 'op' || n.op.kind !== 'binary') continue;
    const stack = a.stack({ node: n.id, port: 'out' });
    if (!stack.length) {
      result.set(n.id, 1);
      continue;
    }
    const key = stack.join(' ');
    if (!outputOf.has(key)) {
      let flow: Ref = { node: stack[0], port: 'flow' };
      for (const inner of stack.slice(1)) {
        const id = `steps${nodes.length}`;
        nodes.push({ id, kind: 'join', outer: flow, inner: { node: inner, port: 'flow' } });
        flow = { node: id, port: 'out' };
      }
      const id = `steps${nodes.length}`;
      nodes.push({ id, kind: 'collect', how: 'list', flow, value: { node: 'one', port: 'out' } });
      outputs.push({ name: id, value: { node: id, port: 'out' } });
      outputOf.set(key, id);
    }
    outputOf.set(n.id, outputOf.get(key)!);
  }
  const lists = interpret({ name: 'p', nodes, outputs }, inputs, externs);
  for (const n of program.nodes) if (outputOf.has(n.id)) result.set(n.id, lists[outputOf.get(n.id)!].length);
  return result;
}

test('1000 random programs: compiled code agrees with the interpreter, and each node runs exactly when it is needed', () => {
  const count = Number(process.env.COUNT ?? 1000);
  let loops = 0, passes = 0, nested = 0, saved = 0, guards = 0, cells = 0, exact = 0, eager = 0, cautious = 0;
  for (let seed = 1; seed <= count; seed++) {
    const program = randomProgram(seed, 6 + (seed % 20) + (seed > 1000 ? seed % 37 : 0));
    const asked = new Set<string>(), askedIL = new Set<string>();
    const meaning = interpret(program, inputs, externs, (node, step) => asked.add(`${node}@${step}`));
    const expected = program.outputs.length === 1 ? meaning[program.outputs[0].name] : meaning;
    let source = '';
    try {
      // the intermediate language says the same thing the diagram does, and asks for the same steps of the same nodes
      assert.deepEqual(interpretIL(toIL(program), inputs, externs, (id, step) => askedIL.add(`${id}@${step}`)), meaning, 'the intermediate language means something else');
      assert.deepEqual([...askedIL].sort(), [...asked].sort(), 'the intermediate language asks for different steps');
      source = compile(program);
      assert.deepEqual(run(program, inputs, externs), expected);
      // the program as rewritten for its second passes still means the same
      const lowered = lower(program);
      assert.deepEqual(interpretIL(lowered.fn, inputs, externs), meaning, 'the rewritten program means something else');
      if (lowered.rewrites) passes++;
      if (lowered.saved) saved++;

      // Now with every arithmetic node a call that counts. The interpreter works a node out only
      // when something asks for its value, so the steps it visits are the steps the node is needed in.
      const counted = counting(program);
      const needed = new Map<string, Set<string>>();
      interpret(counted, inputs, { ...externs, tick: ticker(program).tick }, (node, step) => needed.set(node, (needed.get(node) ?? new Set()).add(step)));
      const details = compileDetails(counted);
      source = details.source;
      const ran = ticker(program);
      assert.deepEqual(run(counted, inputs, { ...externs, tick: ran.tick }), expected);
      const limits = steps(program);
      for (const id of limits.keys()) {
        const times = ran.count.get(id) ?? 0;
        // never more than once per step of its flows: nothing is worked out twice
        assert.ok(times <= limits.get(id)!, `${id} ran ${times} times, and its flows take ${limits.get(id)} steps`);
        // and, unless the compiler says it could not manage it here, exactly once per step that needs it
        if (!details.eager.length) assert.equal(times, needed.get(id)?.size ?? 0, `${id} ran ${times} times, and is needed ${needed.get(id)?.size ?? 0} times`);
      }
      if (details.eager.length) eager++;
      else exact++;
      // reported as possibly running something for nothing, but on these inputs nothing did
      if (details.eager.length && [...limits.keys()].every((id) => (ran.count.get(id) ?? 0) === (needed.get(id)?.size ?? 0))) cautious++;
      if (/^\s*if \(/m.test(source)) guards++;
      if (source.includes('once(() =>')) cells++;
      source = compile(program);
    } catch (e) {
      throw new Error(`seed ${seed}: ${(e as Error).message}\n${source}\n${JSON.stringify(program)}`);
    }
    if (process.env.SHOW === String(seed)) console.log(source);
    loops += source.split('for (').length - 1;
    const headers = source.split('\n').filter((l) => l.trim().startsWith('for ('));
    if (headers.some((l) => l.startsWith('    '))) nested++;
  }
  if (process.env.STATS) console.log({ loops, passes, nested, saved, guards, cells, exact, eager, cautious });
  // The sample has to exercise what it claims to: plenty of loops, nested loops, flows with a second pass, saved lists,
  // values that wait in an `if` block, and values that wait in a `once` cell.
  assert.ok(loops > 600, `only ${loops} loops`);
  assert.ok(nested > 80, `only ${nested} programs with a loop inside a loop`);
  assert.ok(passes > 40, `only ${passes} programs with a flow walked in more than one pass`);
  assert.ok(saved > 15, `only ${saved} programs where a second pass reads a list the compiler introduced`);
  assert.ok(guards > 100, `only ${guards} programs with an \`if\` block`);
  assert.ok(cells > 3, `only ${cells} programs with a \`once\` cell`);
  assert.ok(exact > count * 0.6, `only ${exact} programs where every node runs exactly when needed`);
});
