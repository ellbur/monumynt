// The encoding of a Monumynt program: a set of nodes joined by wires, plus
// the named outputs. Plain data, no functions, so a program can be built,
// printed, compared and stored as it is.
//
// A wire is not stored as a thing of its own. Each node lists where its
// inputs come from, as a Ref to an output port of another node. One output
// port may feed any number of inputs: that is one wire, fanned out.
//
// Every output port is either a value port or a flow port (see
// `outputPorts`). Cases are not here yet: this is the list flow only.

export type NodeId = string;

/** An output port of a node: the start of a wire. */
export interface Ref {
  node: NodeId;
  port: string;
}

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export type BinaryOperator = '+' | '-' | '*' | '/' | '%' | '**' | '===' | '!==' | '<' | '<=' | '>' | '>=' | '&&' | '||' | '??';
export type UnaryOperator = '-' | '!';

/**
 * A pure operation on values, described by the JavaScript it stands for.
 * `a`, `b`, ... are the node's arguments in order.
 */
export type Op =
  | { kind: 'binary'; operator: BinaryOperator } //  a + b
  | { kind: 'unary'; operator: UnaryOperator } //    -a
  | { kind: 'call'; fn: string } //                  fn(a, b, ...); fn is a name or a dotted path such as Math.max
  | { kind: 'method'; name: string } //              a.name(b, ...)
  | { kind: 'field'; name: string } //               a.name
  | { kind: 'index' } //                             a[b]
  | { kind: 'array' } //                             [a, b, ...]
  | { kind: 'object'; keys: string[] }; //           { key1: a, key2: b, ... }

/** The kinds of flow. Only lists so far. */
export type FlowKind = 'list';

export type Node =
  /** A value handed to the program from outside. Port: `out`. */
  | { id: NodeId; kind: 'input'; name: string }
  /** A fixed value. Port: `out`. */
  | { id: NodeId; kind: 'const'; value: Json; name?: string }
  /** A pure operation. Port: `out`. */
  | { id: NodeId; kind: 'op'; op: Op; args: Ref[]; name?: string }
  /**
   * Opens a value into a flow. Ports: `flow` (the flow wire) and `el` (the
   * value wire that stands for each element).
   *
   * `within` names a flow this one is nested inside. It is only needed when
   * the source does not already sit in that flow: opening two unrelated
   * lists gives two unrelated flows, and `within` is how the program says
   * which one is the inner loop. `name` names the element.
   */
  | { id: NodeId; kind: 'uncollect'; flow: FlowKind; source: Ref; within?: Ref; name?: string }
  /** Closes a flow: gathers `value`, once per step of `flow`, into a list. Port: `out`. */
  | { id: NodeId; kind: 'collect'; how: 'list'; flow: Ref; value: Ref; name?: string }
  /** Two nested flows become one. No values take part. Port: `out` (a flow). */
  | { id: NodeId; kind: 'join'; outer: Ref; inner: Ref };

export type NodeOf<K extends Node['kind']> = Extract<Node, { kind: K }>;

export interface Output {
  name: string;
  value: Ref;
}

export interface Program {
  name: string;
  /** In the order the author made them. Only used to keep generated output in a familiar order. */
  nodes: Node[];
  outputs: Output[];
}

export type PortKind = 'value' | 'flow';

/** The output ports of a node, left to right as they are drawn. */
export function outputPorts(node: Node): Array<{ port: string; kind: PortKind }> {
  switch (node.kind) {
    case 'uncollect':
      return [{ port: 'flow', kind: 'flow' }, { port: 'el', kind: 'value' }];
    case 'join':
      return [{ port: 'out', kind: 'flow' }];
    default:
      return [{ port: 'out', kind: 'value' }];
  }
}

/** The input wires of a node, with the kind each one must be. */
export function inputRefs(node: Node): Array<{ name: string; ref: Ref; kind: PortKind }> {
  switch (node.kind) {
    case 'input':
    case 'const':
      return [];
    case 'op':
      return node.args.map((ref, i) => ({ name: argName(i), ref, kind: 'value' as const }));
    case 'uncollect':
      return [
        ...(node.within ? [{ name: 'within', ref: node.within, kind: 'flow' as const }] : []),
        { name: 'in', ref: node.source, kind: 'value' as const },
      ];
    case 'collect':
      return [{ name: 'flow', ref: node.flow, kind: 'flow' }, { name: 'el', ref: node.value, kind: 'value' }];
    case 'join':
      return [{ name: 'outer', ref: node.outer, kind: 'flow' }, { name: 'inner', ref: node.inner, kind: 'flow' }];
  }
}

/** a, b, c, ... */
export const argName = (i: number) => (i < 26 ? String.fromCharCode(97 + i) : `arg${i + 1}`);

export const refKey = (r: Ref) => `${r.node}.${r.port}`;
