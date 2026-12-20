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
//   a commute      (an option flow taken out of an iter flow) an `every`
//                  fill of the iter flow's loop, which asks on each step
//                  whether the option flow took its step there; and a loop
//                  that takes one step `when` that came out true, for the
//                  option flow that comes out. What is collected through
//                  the iter flow inside it is an ordinary fill of the iter
//                  flow's loop: only ever read inside the `when` loop
//   a stop         (an iter flow ended early, on a case) a `first` fill of
//                  the flow's loop: on each step, a small record of the
//                  case that stops the flow and the values that leave with
//                  it, or nothing if the step goes on. The fill is the
//                  first record there was, or `{ kind: 'done' }`. Outside
//                  the loop that record is an ordinary tagged value: the
//                  stop's cases are read off it with `as`, and a merge of
//                  them is a `choose`
//   a collect beside a stop
//                  a `before` or `through` fill: a list cut short where
//                  the `first` fill found its record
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
import type { Block, Entry, Fill, Fn, How, Loop, Val } from './il.js';
import { casesOf, type SplitKind } from './ops.js';
import { caseOfPort, casePort, casesOfNode, DONE, stopPort, type NodeOf, type Program, type Ref } from './program.js';

/** How the record a stop leaves shows its case: `{ kind: 'break', ... }`, or `{ kind: 'done' }`. */
const stopHow = (n: NodeOf<'stop'>): SplitKind => ({ kind: 'tagged', field: 'kind', cases: casesOfNode(n) });
/** The id of the `first` fill a stop becomes. */
const outcomeOf = (stop: string) => `${stop}:outcome`;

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
    // (a value from outside the stopped flow that leaves with a case is that same value)
    if (n.kind === 'stop' && fromOutside(n, r.port)) return val(fromOutside(n, r.port)!);
    if (n.kind === 'split' || n.kind === 'stop') return { ref: `${n.id}:${r.port}` }; // the value in one case
    return n.kind === 'const' && !n.name ? { lit: n.value } : { ref: n.id };
  };
  /** For a value port of a stop: the value that went in, if it sits outside the stopped flow altogether. (It then needs no carrying out.) */
  const fromOutside = (n: NodeOf<'stop'>, port: string): Ref | undefined => {
    const s = n.stops.find((x) => port.startsWith(`${x.name}.`));
    const value = s?.values[Number(port.slice(s.name.length + 1))];
    const wire = a.flowWire(n.flow);
    return value && !a.stack(value).includes(wire.stack[wire.outside]) ? value : undefined;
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

  // A commute: the option flow it takes out is a loop of one step, taken when every step of the
  // iter flow had its own. Nothing here says the iter flow's loop stops early. It may, because an
  // `every` fill asks no further than the first step that went without, and everything else is
  // read only inside the `when` loop.
  /** Whether a flow took a step, as a value in the block around it. */
  const stepped = (flow: string): Val => {
    const c = a.commute(flow);
    if (c) return { ref: `${flow}:every` }; // a commuted flow steps when its `every` came out true
    return { ref: `${flow}:there` };
  };
  for (const n of program.nodes) {
    if (n.kind !== 'commute') continue;
    const { outer, inner } = a.commute(n.id)!, at = a.position(n.id);
    const around = a.flows(a.flowWire({ node: n.id, port: 'outside' }).stack).slice(0, -1);
    const loop = { at: Infinity, entry: { kind: 'loop' as const, id: n.id, over: { ref: `${n.id}:every` }, maybe: true as const, when: true as const, fills: [], body: [] } };
    loops.set(n.id, loop);
    entries(around).push(loop);
    // the question, asked on each step of the iter flow
    const opened = a.commute(inner) ? undefined : a.uncollect(inner);
    if (opened && !entries([...around, outer]).some((e) => e.entry.kind === 'def' && e.entry.id === `${inner}:there`))
      entries([...around, outer]).push({ at, entry: { kind: 'def', id: `${inner}:there`, op: { kind: 'there' }, args: [val(opened.source)] } });
    loops.get(outer)!.entry.fills.push({ id: `${n.id}:every`, name: n.name ?? 'complete', how: 'every' });
    entries([...around, outer]).push({ at, entry: { kind: 'yield', to: `${n.id}:every`, value: stepped(inner) } });
    loops.get(outer)!.at = Math.min(loops.get(outer)!.at, at);
  }

  /** A fill of the outermost loop a flow wire covers, with its yield in the body of the innermost. */
  const fill = (id: string, name: string | undefined, how: How, around: FlowWire, value: Val, at: number, more: Pick<Fill, 'by' | 'otherwise'> = {}) => {
    const wire = loopsOf(around);
    loops.get(wire.stack[wire.outside])!.entry.fills.push({ id, ...named(name), how, ...more });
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
    if (list.kind === 'collect' && list.how === 'list' && !a.flowWire(list.flow).stop) return fill(n.id, n.name, 'sum', a.flowWire(list.flow), val(list.value), at);
    const each = `${n.id}:each`, stack = blockOf({ node: n.id, port: 'out' });
    const loop = { at, entry: { kind: 'loop' as const, id: each, over: val(n.args[0]), fills: [], body: [] } };
    loops.set(each, loop);
    entries(stack).push(loop);
    fill(n.id, n.name, 'sum', { stack: [...stack, each], outside: stack.length }, { ref: each }, at);
  };

  /** How a split or a stop shows which case came up, and the value that shows it. */
  const chooser = (n: NodeOf<'split'> | NodeOf<'stop'>) =>
    n.kind === 'split' ? { op: { kind: 'choose' as const, split: n.id, how: n.how } } : { op: { kind: 'choose' as const, split: n.id, how: stopHow(n), closed: true as const } };
  const tested = (n: NodeOf<'split'> | NodeOf<'stop'>): Val => (n.kind === 'split' ? val(n.source) : { ref: outcomeOf(n.id) });
  /** A name for a value in a record, from what the program called it. */
  const hint = (r: Ref): string | undefined => {
    const n = a.node(r.node);
    return n.kind === 'split' ? hint(n.source) : n.kind === 'join' || n.kind === 'commute' || n.kind === 'stop' ? undefined : n.name;
  };

  /** Whether a wire carries something worked out (as against a value that is simply there: an input, an element, a constant, a case's own value). */
  const worked = (r: Ref) => ['op', 'merge', 'collect'].includes(a.node(r.node).kind);

  /**
   * A stop. On each step of the flow, `hit`: the record of the case that
   * stops it there, or `null`. It is a choice for each split on the way to
   * a stopping case, with `null` wherever the step goes on. Two cases that
   * could both come up are asked in the order they are written, so the
   * first one wins. The flow's loop gets a `first` fill of `hit`.
   */
  const stop = (n: NodeOf<'stop'>, at: number) => {
    const wire = a.flowWire(n.flow), step = a.flows(wire.stack), outcome = outcomeOf(n.id);
    let made = 0;
    const def = (entry: Omit<Extract<Entry, { kind: 'def' }>, 'kind' | 'id'>): Val => {
      const id = `${n.id}:hit${++made}`;
      entries(step).push({ at, entry: { kind: 'def', id, ...entry } });
      return { ref: id };
    };
    const carried = (s: NodeOf<'stop'>['stops'][number]) => s.values.flatMap((v, i) => (fromOutside(n, stopPort(s.name, i)) ? [] : [{ v, i }]));
    const keysOf = new Map(n.stops.map((s) => {
      const keys: string[] = [];
      for (const { v: value } of carried(s)) {
        const wanted = hint(value) ?? 'value';
        let key = wanted;
        for (let i = 2; key === 'kind' || keys.includes(key); i++) key = `${wanted}${i}`;
        keys.push(key);
      }
      return [s.name, keys] as const;
    }));
    type Open = { stop: NodeOf<'stop'>['stops'][number]; rest: string[] };
    const hit = (open: Open[]): Val => {
      if (!open.length) return { lit: null };
      const [head] = open;
      // (each value is held, not worked out: leaving with it does not mean anything will read it)
      if (!head.rest.length) return def({ op: { kind: 'object', keys: ['kind', ...keysOf.get(head.stop.name)!] }, args: [{ lit: head.stop.name }, ...carried(head.stop).map(({ v }) => (worked(v) ? def({ op: { kind: 'hold' }, args: [val(v)] }) : val(v)))] });
      const { split } = a.caseOf(head.rest[0]);
      const asks = (x: Open) => x.rest.length > 0 && a.caseOf(x.rest[0]).split.id === split.id;
      const arms = casesOfNode(split).map((name) => hit(open.filter((x) => !asks(x) || a.caseOf(x.rest[0]).name === name).map((x) => (asks(x) ? { ...x, rest: x.rest.slice(1) } : x))));
      if (arms.every((arm) => 'lit' in arm && arm.lit === null)) return { lit: null };
      return def({ ...chooser(split), args: [tested(split), ...arms] });
    };
    const value = hit(n.stops.map((s) => ({ stop: s, rest: a.caseWire(s.case).slice(wire.stack.length) })));
    fill(outcome, n.name ?? 'stopped', 'first', wire, value, at, { otherwise: { kind: DONE } });
    // Outside the loop: each case's values, read off the record known to be of that case.
    const outside = a.flows(a.caseWire({ node: n.id, port: casePort(DONE) }).slice(0, -1));
    for (const s of n.stops) {
      if (!carried(s).length) continue;
      entries(outside).push({ at, entry: { kind: 'def', id: `${n.id}:${s.name}`, op: { kind: 'as', split: n.id, how: stopHow(n), case: s.name }, args: [{ ref: outcome }] } });
      carried(s).forEach(({ v, i }, at_) => {
        const read = { op: { kind: 'field' as const, name: keysOf.get(s.name)![at_] }, args: [{ ref: `${n.id}:${s.name}` }] };
        if (!worked(v)) return void entries(outside).push({ at, entry: { kind: 'def', id: `${n.id}:${stopPort(s.name, i)}`, ...read } });
        entries(outside).push({ at, entry: { kind: 'def', id: `${n.id}:${stopPort(s.name, i)}:held`, ...read } });
        entries(outside).push({ at, entry: { kind: 'def', id: `${n.id}:${stopPort(s.name, i)}`, op: { kind: 'ask' }, args: [{ ref: `${n.id}:${stopPort(s.name, i)}:held` }] } });
      });
    }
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
        const split = a.node(n.arms[0].case.node) as NodeOf<'split'> | NodeOf<'stop'>;
        const arms = casesOfNode(split).map((name) => val(n.arms.find((arm) => caseOfPort(arm.case.port) === name)!.value));
        entries(blockOf({ node: n.id, port: 'out' })).push({ at, entry: { kind: 'def', id: n.id, ...named(n.name), ...chooser(split), args: [tested(split), ...arms] } });
        break;
      }
      case 'stop':
        stop(n, at);
        break;
      case 'collect': {
        const wire = a.flowWire(n.flow);
        // beside a stop, a list cut short; after one (an ordinary collect of the flow it hands on), the
        // same list, which the program can only read where nothing stopped the flow
        if (wire.stop) {
          // A value in a case that every step going on is sure to be in: said as a choice, like any value
          // read out of a case. (The other cases stop the flow, so what they would give is never asked.)
          let value = val(n.value);
          const inside = a.stack(n.value).slice(wire.stack.length);
          [...inside].reverse().forEach((entry, i) => {
            const { split, name } = a.caseOf(entry), id = `${n.id}:in${inside.length - i}`;
            entries(a.flows(wire.stack)).push({ at, entry: { kind: 'def', id, ...chooser(split), args: [tested(split), ...casesOfNode(split).map((c): Val => (c === name ? value : { lit: null }))] } });
            value = { ref: id };
          });
          fill(n.id, n.name, n.steps ?? 'before', wire, value, at, { by: outcomeOf(wire.stop) });
        }
        else fill(n.id, n.name, n.how === 'nullable' ? 'maybe' : 'list', wire, val(n.value), at);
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
