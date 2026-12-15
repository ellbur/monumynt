// Typed handles for writing programs by hand. The program itself is plain
// data with string port names (program.ts); the builder hands back `Value`
// and `Flow` handles, so a port name is never spelled out and TypeScript
// refuses a flow where a value belongs.
//
//   const b = new Builder('fahrenheit');
//   const each = b.uncollect(b.input('temps'), { name: 'c' });
//   const f = b.binary('+', b.binary('*', each.el, 1.8), 32);
//   const program = b.finish({ fahrenheit: b.collect(each.flow, f) });
//
// Sharing is by handle: use one handle twice and both uses are one wire.

import type { BinaryOperator, Json, Node, NodeId, NodeOp, Program, Ref, UnaryOperator } from './program.js';

export type Value = Ref & { readonly kind: 'value' };
export type Flow = Ref & { readonly kind: 'flow' };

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
    if (node.kind === 'input' || node.kind === 'join') throw new Error(`${node.id} cannot be renamed`);
    node.name = name;
    return value;
  }

  /**
   * Opens a list into a list flow and an element. `name` names the element;
   * `within` nests the new flow inside another one (see program.ts).
   */
  uncollect(source: Arg, opts: { name?: string; within?: Flow } = {}): { flow: Flow; el: Value } {
    const id = this.id('uncollect');
    this.nodes.push({
      id, kind: 'uncollect', flow: 'list', source: this.arg(source),
      ...(opts.within ? { within: plain(opts.within) } : {}),
      ...(opts.name ? { name: opts.name } : {}),
    });
    return { flow: { node: id, port: 'flow', kind: 'flow' }, el: this.value(id, 'el') };
  }

  /** Closes a flow, gathering `value` into a list. */
  collect(flow: Flow, value: Arg, opts: { name?: string } = {}): Value {
    const id = this.id('collect');
    this.nodes.push({ id, kind: 'collect', how: 'list', flow: plain(flow), value: this.arg(value), ...opts });
    return this.value(id);
  }

  /** Two nested flows become one. */
  join(outer: Flow, inner: Flow): Flow {
    const id = this.id('join');
    this.nodes.push({ id, kind: 'join', outer: plain(outer), inner: plain(inner) });
    return { node: id, port: 'out', kind: 'flow' };
  }

  /** Closes the program: the named values are its outputs. */
  finish(outputs: Record<string, Arg>): Program {
    const outs = Object.entries(outputs).map(([name, v]) => ({ name, value: this.arg(v) }));
    return { name: this.name, nodes: this.nodes, outputs: outs };
  }
}
