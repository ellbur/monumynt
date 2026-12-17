// The front end: a program (the diagram) written in the intermediate language.
//
// This is the part that knows about flows, and it says only what the program
// means. Each node becomes one piece:
//
//   an op          a definition, in the block for the flows its wire is inside
//   an uncollect   a loop, in the block for the flows around it. A nullable
//                  uncollect is a loop too: one that takes a step if its
//                  value is there, and none if it is missing
//   a collect      a fill of the outermost loop its flow wire covers, and a
//                  yield in the body of the innermost. A list collect makes a
//                  list; a nullable collect, the one value or `null`
//   a sum          the same, kept as a running total instead of a list
//   a join         nothing of its own: it only decided where a yield is written
//   a split        an `as` definition for each case that hands on a value
//   a merge        a `choose` definition
//
// A case is not a block. Something inside a case is written in the block of
// the flows around it, and is simply not needed unless its case comes up.
//
// Which block a thing goes in comes straight from the flow stacks that
// analyze.ts works out. Nothing here decides how many `for` loops there will
// be, what is saved from one to the next, or what waits: that is the back
// end's job.

import { analyze, type FlowWire } from './analyze.js';
import type { Block, Entry, Fn, How, Loop, Val } from './il.js';
import { casesOf } from './ops.js';
import { caseOfPort, type NodeOf, type Program, type Ref } from './program.js';

export function toIL(program: Program): Fn {
  const a = analyze(program);

  /** Entries are kept with the place of their node in the program, so each block can follow the author's order. */
  const blocks = new Map<string, Array<{ at: number; entry: Entry }>>();
  const entries = (path: string[]) => {
    const key = path.join(' ');
    if (!blocks.has(key)) blocks.set(key, []);
    return blocks.get(key)!;
  };

  const val = (r: Ref): Val => {
    const n = a.node(r.node);
    if (n.kind === 'split') return { ref: `${n.id}:${r.port}` }; // the value in one case
    return n.kind === 'const' && !n.name ? { lit: n.value } : { ref: n.id };
  };
  /** The block a value is written in: the flows of its stack. The cases it is inside do not make blocks. */
  const blockOf = (r: Ref) => a.flows(a.stack(r));
  /** A flow wire with the cases around it left out. */
  const loopsOf = (wire: FlowWire): FlowWire => ({ stack: a.flows(wire.stack), outside: a.flows(wire.stack.slice(0, wire.outside)).length });
  const named = (name: string | undefined) => (name === undefined ? {} : { name });

  const loops = new Map<string, { at: number; entry: Loop }>();
  for (const n of program.nodes) {
    if (n.kind !== 'uncollect') continue;
    const loop = { at: Infinity, entry: { kind: 'loop' as const, id: n.id, ...named(n.name), over: val(n.source), ...(n.from === 'nullable' ? { maybe: true as const } : {}), fills: [], body: [] } };
    loops.set(n.id, loop);
    entries(blockOf({ node: n.id, port: 'el' }).slice(0, -1)).push(loop);
  }

  /** A fill of the outermost loop a flow wire covers, with its yield in the body of the innermost. */
  const fill = (id: string, name: string | undefined, how: How, around: FlowWire, value: Val, at: number) => {
    const wire = loopsOf(around);
    loops.get(wire.stack[wire.outside])!.entry.fills.push({ id, ...named(name), how });
    entries(wire.stack).push({ at, entry: { kind: 'yield', to: id, value } });
    // a loop is written where the first thing that needs it is
    for (const flow of wire.stack.slice(wire.outside)) loops.get(flow)!.at = Math.min(loops.get(flow)!.at, at);
  };

  /**
   * A sum is a running total. If the list being summed is a collect, the
   * total is kept by the same loop that would fill that list, from the same
   * values. Any other list gets a loop of its own to add it up.
   */
  const sum = (n: NodeOf<'op'>, at: number) => {
    const list = a.node(n.args[0].node);
    if (list.kind === 'collect' && list.how === 'list') return fill(n.id, n.name, 'sum', a.flowWire(list.flow), val(list.value), at);
    const each = `${n.id}:each`, stack = blockOf({ node: n.id, port: 'out' });
    const loop = { at, entry: { kind: 'loop' as const, id: each, over: val(n.args[0]), fills: [], body: [] } };
    loops.set(each, loop);
    entries(stack).push(loop);
    fill(n.id, n.name, 'sum', { stack: [...stack, each], outside: stack.length }, { ref: each }, at);
  };

  program.nodes.forEach((n, at) => {
    switch (n.kind) {
      case 'const':
        if (n.name) entries([]).push({ at, entry: { kind: 'def', id: n.id, name: n.name, op: { kind: 'const', value: n.value }, args: [] } });
        break;
      case 'op':
        if (n.op.kind === 'sum') sum(n, at);
        else entries(blockOf({ node: n.id, port: 'out' })).push({ at, entry: { kind: 'def', id: n.id, ...named(n.name), op: n.op, args: n.args.map(val) } });
        break;
      case 'split':
        if (n.how.kind === 'tagged')
          for (const name of casesOf(n.how)) {
            const r = { node: n.id, port: name };
            entries(blockOf(r)).push({ at, entry: { kind: 'def', id: `${n.id}:${name}`, op: { kind: 'as', split: n.id, how: n.how, case: name }, args: [val(n.source)] } });
          }
        break;
      case 'merge': {
        const split = a.node(n.arms[0].case.node) as NodeOf<'split'>;
        const arms = casesOf(split.how).map((name) => val(n.arms.find((arm) => caseOfPort(arm.case.port) === name)!.value));
        entries(blockOf({ node: n.id, port: 'out' })).push({ at, entry: { kind: 'def', id: n.id, ...named(n.name), op: { kind: 'choose', split: split.id, how: split.how }, args: [val(split.source), ...arms] } });
        break;
      }
      case 'collect':
        fill(n.id, n.name, n.how === 'nullable' ? 'maybe' : 'list', a.flowWire(n.flow), val(n.value), at);
        break;
    }
  });

  for (const [id, loop] of loops) if (loop.at === Infinity) loop.at = a.position(id);

  const block = (path: string[]): Block =>
    entries(path)
      .sort((x, y) => x.at - y.at)
      .map(({ entry }) => (entry.kind === 'loop' ? { ...entry, body: block([...path, entry.id]) } : entry));

  return {
    name: program.name,
    params: program.nodes.flatMap((n) => (n.kind === 'input' ? [{ id: n.id, name: n.name }] : [])),
    body: block([]),
    results: program.outputs.map((o) => ({ name: o.name, value: val(o.value) })),
  };
}
