// Typed handles for writing programs by hand. The program itself is plain
// data with string port names (program.ts); the builder hands back `Value`,
// `Flow` and `Case` handles, so a port name is never spelled out and
// TypeScript refuses a flow where a value belongs.
//
//   const b = new Builder('fahrenheit');
//   const each = b.uncollect(b.input('temps'), { name: 'c' });
//   const f = b.binary('+', b.binary('*', each.el, 1.8), 32);
//   const program = b.finish({ fahrenheit: b.collect(each.flow, f) });
//
// A case split hands back one handle per case, and a merge closes it:
//
//   const b = new Builder('shipping');
//   const order = b.input('order');
//   const express = b.yesNo(b.field(order, 'express'));
//   const cost = b.merge([[express.yes, b.binary('*', b.field(order, 'weight'), 3)], [express.no, 5]]);
//   const program = b.finish({ cost });
//
// Sharing is by handle: use one handle twice and both uses are one wire.

import { casePort, DONE, stopPort, type Steps, type BinaryOperator, type Json, type Node, type NodeId, type NodeOp, type Program, type Ref, type UnaryOperator } from './program.js';

export type Value = Ref & { readonly kind: 'value' };
export type Flow = Ref & { readonly kind: 'flow' };
export type Case = Ref & { readonly kind: 'case' };

/** A value handle, or a plain number, string, boolean or null, which becomes a const node. */
export type Arg = Value | number | string | boolean | null;

const plain = (r: Ref): Ref => ({ node: r.node, port: r.port });

export class Builder {
  private nodes: Node[] = [];
  private counts = new Map<string, number>();

  constructor(private name: string) {}

  private id(kind: string): NodeId {
    const n = (this.counts.get(kind) ?? 0) + 1;
    this.counts.set(kind, n);
    return `${kind}${n}`;
  }
  private value(node: NodeId, port = 'out'): Value {
    return { node, port, kind: 'value' };
  }
  private arg(a: Arg): Ref {
    return plain(a !== null && typeof a === 'object' ? a : this.lit(a));
  }

  /** A value handed to the program from outside. Asking for the same name again gives the same input. */
  input(name: string): Value {
    const had = this.nodes.find((n) => n.kind === 'input' && n.name === name);
    if (had) return this.value(had.id);
    const id = this.id('input');
    this.nodes.push({ id, kind: 'input', name });
    return this.value(id);
  }

  /** A fixed value. */
  lit(value: Json, opts: { name?: string } = {}): Value {
    const id = this.id('const');
    this.nodes.push({ id, kind: 'const', value, ...opts });
    return this.value(id);
  }

  op(op: NodeOp, args: Arg[], opts: { name?: string } = {}): Value {
    const id = this.id('op');
    this.nodes.push({ id, kind: 'op', op, args: args.map((a) => this.arg(a)), ...opts });
    return this.value(id);
  }

  /** `a + b` and friends. */
  binary(operator: BinaryOperator, a: Arg, b: Arg, opts?: { name?: string }): Value {
    return this.op({ kind: 'binary', operator }, [a, b], opts);
  }
  unary(operator: UnaryOperator, a: Arg, opts?: { name?: string }): Value {
    return this.op({ kind: 'unary', operator }, [a], opts);
  }
  /** `fn(args)`: fn is a name or a dotted path, like `Math.max`. */
  call(fn: string, args: Arg[], opts?: { name?: string }): Value {
    return this.op({ kind: 'call', fn }, args, opts);
  }
  /** The total of a list of numbers. */
  sum(list: Arg, opts?: { name?: string }): Value {
    return this.op({ kind: 'sum' }, [list], opts);
  }
  /** `target.name(args)` */
  method(target: Arg, name: string, args: Arg[] = [], opts?: { name?: string }): Value {
    return this.op({ kind: 'method', name }, [target, ...args], opts);
  }
  /** `target.name` */
  field(target: Arg, name: string, opts?: { name?: string }): Value {
    return this.op({ kind: 'field', name }, [target], opts);
  }
  /** `target[index]` */
  index(target: Arg, index: Arg, opts?: { name?: string }): Value {
    return this.op({ kind: 'index' }, [target, index], opts);
  }
  /** `[a, b, ...]` */
  array(items: Arg[], opts?: { name?: string }): Value {
    return this.op({ kind: 'array' }, items, opts);
  }
  /** `{ key: value, ... }` */
  object(fields: Record<string, Arg>, opts?: { name?: string }): Value {
    return this.op({ kind: 'object', keys: Object.keys(fields) }, Object.values(fields), opts);
  }

  /** Gives the node behind a value a name, which the compiled code uses for its variable. */
  named(name: string, value: Value): Value {
    const node = this.nodes.find((n) => n.id === value.node)!;
    if (node.kind === 'input' || node.kind === 'join' || node.kind === 'split' || node.kind === 'commute' || node.kind === 'stop') throw new Error(`${node.id} cannot be renamed`);
    node.name = name;
    return value;
  }

  /**
   * Opens a list into an iter flow and an element. `name` names the element;
   * `within` nests the new flow inside another flow or a case (see program.ts).
   */
  uncollect(source: Arg, opts: { name?: string; within?: Flow | Case } = {}): { flow: Flow; el: Value } {
    const id = this.id('uncollect');
    this.nodes.push({
      id, kind: 'uncollect', from: 'list', source: this.arg(source),
      ...(opts.within ? { within: plain(opts.within) } : {}),
      ...(opts.name ? { name: opts.name } : {}),
    });
    return { flow: { node: id, port: 'flow', kind: 'flow' }, el: this.value(id, 'el') };
  }

  /**
   * Opens a value that may be missing (`null` or `undefined`) into an option
   * flow, and `el`, the same value known to be there. What is worked out
   * from `el` is only worked out when the value is there.
   */
  uncollectNullable(source: Arg, opts: { name?: string; within?: Flow | Case } = {}): { flow: Flow; el: Value } {
    const id = this.id('uncollect');
    this.nodes.push({
      id, kind: 'uncollect', from: 'nullable', source: this.arg(source),
      ...(opts.within ? { within: plain(opts.within) } : {}),
      ...(opts.name ? { name: opts.name } : {}),
    });
    return { flow: { node: id, port: 'flow', kind: 'flow' }, el: this.value(id, 'el') };
  }

  /** Closes an iter flow: `value`, once per step, gathered into a list. */
  collect(flow: Flow, value: Arg, opts: { name?: string } = {}): Value {
    const id = this.id('collect');
    this.nodes.push({ id, kind: 'collect', how: 'list', flow: plain(flow), value: this.arg(value), ...opts });
    return this.value(id);
  }

  /**
   * Stops an iter flow at the first step where one of the cases comes up.
   * Each entry of `on` is a case that stops it, and the values that leave
   * the loop with it (the values of that step):
   *
   *   const token = b.uncollect(b.input('tokens'));
   *   const kind = b.tagged(token.el, 'kind', ['break', 'word']);
   *   const stop = b.stop(token.flow, { break: [kind.break.case, kind.break.value] });
   *   const result = b.merge([[stop.on.break.case, b.field(stop.on.break.values[0], 'spelling')], [stop.done, 'EOF']]);
   *
   * Two cases on one step: the one written first wins. `done` is the case
   * of a flow that ran to its end, and `flow` is the flow as far as it got:
   * `b.collectBefore(stop.flow, x)` is the list of `x` from the steps before
   * the stop, whichever way the flow ended. `name` names the variable the
   * compiled code keeps the outcome in.
   */
  stop<K extends string>(flow: Flow, on: Record<K, [Case, ...Arg[]]>, opts: { name?: string } = {}): { flow: Flow; done: Case; on: Record<K, { case: Case; values: Value[] }> } {
    const id = this.id('stop');
    const stops = (Object.entries(on) as Array<[K, [Case, ...Arg[]]]>).map(([name, [c, ...values]]) => ({ name, case: plain(c), values: values.map((v) => this.arg(v)) }));
    this.nodes.push({ id, kind: 'stop', flow: plain(flow), stops, ...opts });
    return {
      flow: { node: id, port: 'flow', kind: 'flow' },
      done: { node: id, port: casePort(DONE), kind: 'case' },
      on: Object.fromEntries(stops.map((s) => [s.name, { case: { node: id, port: casePort(s.name), kind: 'case' }, values: s.values.map((_, i) => this.value(id, stopPort(s.name, i))) }])) as Record<K, { case: Case; values: Value[] }>,
    };
  }

  /** Beside a stop: the list of `value` from the steps before the one that stopped the flow. There whichever way the flow ended. */
  collectBefore(flow: Flow, value: Arg, opts: { name?: string } = {}): Value {
    return this.collectSteps('before', flow, value, opts);
  }
  /** Beside a stop: the list of `value` from the steps up to and including the one that stopped the flow. */
  collectThrough(flow: Flow, value: Arg, opts: { name?: string } = {}): Value {
    return this.collectSteps('through', flow, value, opts);
  }
  private collectSteps(steps: Steps, flow: Flow, value: Arg, opts: { name?: string }): Value {
    const id = this.id('collect');
    this.nodes.push({ id, kind: 'collect', how: 'list', flow: plain(flow), value: this.arg(value), steps, ...opts });
    return this.value(id);
  }

  /**
   * Closes an option flow into a value that may be `null`: `value` if the
   * flow took its step, `null` if it did not. One way to close an option
   * flow among several; joining it into the flow around it is another.
   */
  collectNullable(flow: Flow, value: Arg, opts: { name?: string } = {}): Value {
    const id = this.id('collect');
    this.nodes.push({ id, kind: 'collect', how: 'nullable', flow: plain(flow), value: this.arg(value), ...opts });
    return this.value(id);
  }

  /** Two nested flows become one. An iter flow with an option flow inside it keeps only the steps where the value was there. */
  join(outer: Flow, inner: Flow): Flow {
    const id = this.id('join');
    this.nodes.push({ id, kind: 'join', outer: plain(outer), inner: plain(inner) });
    return { node: id, port: 'out', kind: 'flow' };
  }

  /**
   * Takes an option flow out of the iter flow it was opened in. `outside`
   * is the option flow, now around the other: it takes its step when every
   * step of the iter flow had one. `inside` is the iter flow, now within
   * it, with the same steps and the same values as before.
   *
   *   const line = b.uncollect(lines), number = b.uncollectNullable(b.field(line.el, 'number'));
   *   const every = b.commute(line.flow, number.flow);
   *   const numbers = b.collectNullable(every.outside, b.collect(every.inside, number.el));
   *
   * `name` names the yes/no the compiled code keeps for "every step had one".
   */
  commute(outer: Flow, inner: Flow, opts: { name?: string } = {}): { outside: Flow; inside: Flow } {
    const id = this.id('commute');
    this.nodes.push({ id, kind: 'commute', outer: plain(outer), inner: plain(inner), ...opts });
    return { outside: { node: id, port: 'outside', kind: 'flow' }, inside: { node: id, port: 'inside', kind: 'flow' } };
  }

  /**
   * Splits a value into two cases: `yes` if it is true (as JavaScript's `if`
   * takes it), `no` otherwise. `within` puts the split inside a flow or a
   * case the value is not already in.
   */
  yesNo(source: Arg, opts: { within?: Flow | Case } = {}): { yes: Case; no: Case } {
    const id = this.id('split');
    this.nodes.push({ id, kind: 'split', how: { kind: 'yesNo' }, source: this.arg(source), ...(opts.within ? { within: plain(opts.within) } : {}) });
    return { yes: { node: id, port: casePort('yes'), kind: 'case' }, no: { node: id, port: casePort('no'), kind: 'case' } };
  }

  /**
   * Splits a record by the case its `field` names: `b.tagged(shape, 'kind',
   * ['circle', 'square'])` gives `circle` and `square`, each with the case
   * wire and the record itself, known to be in that case.
   */
  tagged<K extends string>(source: Arg, field: string, cases: readonly K[], opts: { within?: Flow | Case } = {}): Record<K, { value: Value; case: Case }> {
    const id = this.id('split');
    this.nodes.push({ id, kind: 'split', how: { kind: 'tagged', field, cases: [...cases] }, source: this.arg(source), ...(opts.within ? { within: plain(opts.within) } : {}) });
    return Object.fromEntries(cases.map((name) => [name, { value: this.value(id, name), case: { node: id, port: casePort(name), kind: 'case' } }])) as Record<K, { value: Value; case: Case }>;
  }

  /** Closes a split: each arm is a case and the value for that case. One value comes out, whichever case it was. */
  merge(arms: Array<[Case, Arg]>, opts: { name?: string } = {}): Value {
    const id = this.id('merge');
    this.nodes.push({ id, kind: 'merge', arms: arms.map(([c, v]) => ({ case: plain(c), value: this.arg(v) })), ...opts });
    return this.value(id);
  }

  /** Closes the program: the named values are its outputs. */
  finish(outputs: Record<string, Arg>): Program {
    const outs = Object.entries(outputs).map(([name, v]) => ({ name, value: this.arg(v) }));
    return { name: this.name, nodes: this.nodes, outputs: outs };
  }
}
