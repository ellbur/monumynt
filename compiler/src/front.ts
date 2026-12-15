// The front end: a program (the diagram) written in the intermediate language.
//
// This is the part that knows about flows, and it says only what the program
// means. Each node becomes one piece:
//
//   an op          a definition, in the block for the flows its wire is inside
//   an uncollect   a loop, in the block for the flows around it
//   a collect      a fill of the outermost loop its flow wire covers, and a
//                  yield in the body of the innermost
//   a join         nothing of its own: it only decided where a yield is written
//
// Which block a thing goes in comes straight from the flow stacks that
// analyze.ts works out. Nothing here decides how many `for` loops there will
// be, what is saved from one to the next, or what waits: that is the back
// end's job.

import { analyze } from './analyze.js';
import type { Block, Entry, Fn, Loop, Val } from './il.js';
import type { Program, Ref } from './program.js';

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
    return n.kind === 'const' && !n.name ? { lit: n.value } : { ref: n.id };
  };
  const named = (name: string | undefined) => (name === undefined ? {} : { name });

  const loops = new Map<string, { at: number; entry: Loop }>();
  for (const n of program.nodes) {
    if (n.kind !== 'uncollect') continue;
    const loop = { at: Infinity, entry: { kind: 'loop' as const, id: n.id, ...named(n.name), over: val(n.source), fills: [], body: [] } };
    loops.set(n.id, loop);
    entries(a.stack({ node: n.id, port: 'el' }).slice(0, -1)).push(loop);
  }

  program.nodes.forEach((n, at) => {
    switch (n.kind) {
      case 'const':
        if (n.name) entries([]).push({ at, entry: { kind: 'def', id: n.id, name: n.name, op: { kind: 'const', value: n.value }, args: [] } });
        break;
      case 'op':
        entries(a.stack({ node: n.id, port: 'out' })).push({ at, entry: { kind: 'def', id: n.id, ...named(n.name), op: n.op, args: n.args.map(val) } });
        break;
      case 'collect': {
        const wire = a.flowWire(n.flow);
        loops.get(wire.stack[wire.outside])!.entry.fills.push({ id: n.id, ...named(n.name), how: n.how });
        entries(wire.stack).push({ at, entry: { kind: 'yield', to: n.id, value: val(n.value) } });
        // a loop is written where the first collect that needs it is
        for (const flow of wire.stack.slice(wire.outside)) loops.get(flow)!.at = Math.min(loops.get(flow)!.at, at);
        break;
      }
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
