// The encoding of a Monumynt program: a set of nodes joined by wires, plus
// the named outputs. Plain data, no functions, so a program can be built,
// printed, compared and stored as it is.
//
// A wire is not stored as a thing of its own. Each node lists where its
// inputs come from, as a Ref to an output port of another node. One output
// port may feed any number of inputs: that is one wire, fanned out.
//
// Every output port is a value port, a flow port or a case port (see
// `outputPorts`). There are two kinds of flow so far, the list flow and the
// option flow, and two kinds of case split.

export type NodeId = string;

/** An output port of a node: the start of a wire. */
export interface Ref {
  node: NodeId;
  port: string;
}

export type { BinaryOperator, Json, Op, SplitKind, UnaryOperator } from './ops.js';
import { casesOf, type Json, type Op, type SplitKind } from './ops.js';

/**
 * What an op node does: a plain op, or `sum`, the total of a list of
 * numbers. `sum` is set apart because the compiler knows what it does, where
 * a `call` is opaque to it: summing walks the list, so it is compiled as a
 * running total kept by the loop that makes the list.
 *
 * How a sum should *look* in the diagram is not settled (it belongs with
 * collects that keep only a final value, and with state carried from one
 * step to the next). For now it is drawn as any op is: a box a list goes into.
 */
export type NodeOp = Op | { kind: 'sum' };

/**
 * The kinds of flow.
 *   list     one step per entry of a list
 *   option   one step if a value is there, none if it is missing
 *
 * "Missing" is JavaScript's `null` or `undefined`. Any other value is there,
 * `0`, `''` and `false` included.
 */
export type FlowKind = 'list' | 'option';

/** Whether a value is there, as an option flow takes it. */
export const isThere = (value: unknown) => value !== null && value !== undefined;

export type Node =
  /** A value handed to the program from outside. Port: `out`. */
  | { id: NodeId; kind: 'input'; name: string }
  /** A fixed value. Port: `out`. */
  | { id: NodeId; kind: 'const'; value: Json; name?: string }
  /** A pure operation. Port: `out`. */
  | { id: NodeId; kind: 'op'; op: NodeOp; args: Ref[]; name?: string }
  /**
   * Opens a value into a flow. Ports: `flow` (the flow wire) and `el` (the
   * value wire that stands for each element). A list is opened into a list
   * flow. A value that may be missing is opened into an option flow, and
   * `el` is then that same value, known to be there.
   *
   * `within` names a flow (or a case) this one is nested inside. It is only
   * needed when the source does not already sit there: opening two unrelated
   * lists gives two unrelated flows, and `within` is how the program says
   * which one is the inner loop. `name` names the element.
   */
  | { id: NodeId; kind: 'uncollect'; flow: FlowKind; source: Ref; within?: Ref; name?: string }
  /**
   * Closes a flow. What comes out is as the flow was (`how` says which, and
   * has to agree with the flow wire):
   *   list     `value`, once per step, gathered into a list
   *   option   `value` if the flow took its step, and `null` if it did not
   * Port: `out`.
   */
  | { id: NodeId; kind: 'collect'; how: FlowKind; flow: Ref; value: Ref; name?: string }
  /**
   * Two nested flows become one. No values take part. Port: `out` (a flow).
   * Two option flows make an option flow. With a list flow on either side
   * the result is a list flow: a list flow with an option flow inside it
   * keeps only the steps where the value was there, which is filtering.
   */
  | { id: NodeId; kind: 'join'; outer: Ref; inner: Ref }
  /**
   * Splits a value into cases. The value itself says which case it is in
   * (`how`): no test is wired in. Ports, per case: a case port
   * (`casePort(name)`), and for a tagged split a value port (`name`) that
   * carries the value, known to be in that case. A yes/no split has nothing
   * more to hand on than the case itself, so it has case ports only.
   *
   * What is worked out from a case's value is inside that case, and stays
   * there until a merge closes the split. `within` is as for an uncollect:
   * it puts the split inside a flow or a case its source is not already in.
   */
  | { id: NodeId; kind: 'split'; how: SplitKind; source: Ref; within?: Ref }
  /**
   * Closes a split: one value out, whichever case it was. Each arm pairs a
   * case wire with the value for that case, and the arms cover every case
   * of one split, once each. Only the arm of the case the value is in is
   * needed. Port: `out`.
   */
  | { id: NodeId; kind: 'merge'; arms: Array<{ case: Ref; value: Ref }>; name?: string };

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

export type PortKind = 'value' | 'flow' | 'case';

/** The name of a split's case port for a case. */
export const casePort = (name: string) => `${name}.case`;
/** The case a case port is for. */
export const caseOfPort = (port: string) => port.slice(0, -'.case'.length);

/** The output ports of a node, left to right as they are drawn. */
export function outputPorts(node: Node): Array<{ port: string; kind: PortKind }> {
  switch (node.kind) {
    case 'uncollect':
      return [{ port: 'flow', kind: 'flow' }, { port: 'el', kind: 'value' }];
    case 'join':
      return [{ port: 'out', kind: 'flow' }];
    case 'split':
      return casesOf(node.how).flatMap((name) => [
        ...(node.how.kind === 'tagged' ? [{ port: name, kind: 'value' as const }] : []),
        { port: casePort(name), kind: 'case' as const },
      ]);
    default:
      return [{ port: 'out', kind: 'value' }];
  }
}

/** The input wires of a node, with the kind each one must be. `inside` is a flow wire or a case wire. */
export function inputRefs(node: Node): Array<{ name: string; ref: Ref; kind: PortKind | 'inside' }> {
  switch (node.kind) {
    case 'input':
    case 'const':
      return [];
    case 'op':
      return node.args.map((ref, i) => ({ name: argName(i), ref, kind: 'value' as const }));
    case 'uncollect':
      return [
        ...(node.within ? [{ name: 'within', ref: node.within, kind: 'inside' as const }] : []),
        { name: 'in', ref: node.source, kind: 'value' as const },
      ];
    case 'split':
      return [
        ...(node.within ? [{ name: 'within', ref: node.within, kind: 'inside' as const }] : []),
        { name: 'in', ref: node.source, kind: 'value' as const },
      ];
    case 'merge':
      return node.arms.flatMap((arm, i) => [
        { name: `v${i}`, ref: arm.value, kind: 'value' as const },
        { name: `c${i}`, ref: arm.case, kind: 'case' as const },
      ]);
    case 'collect':
      return [{ name: 'flow', ref: node.flow, kind: 'flow' }, { name: 'el', ref: node.value, kind: 'value' }];
    case 'join':
      return [{ name: 'outer', ref: node.outer, kind: 'flow' }, { name: 'inner', ref: node.inner, kind: 'flow' }];
  }
}

/**
 * The kind of flow on a flow wire: an uncollect's own kind, and for a join
 * a list flow unless both sides are option flows.
 */
export function flowKind(ref: Ref, node: (id: NodeId) => Node | undefined): FlowKind {
  const n = node(ref.node);
  if (n?.kind === 'uncollect') return n.flow;
  if (n?.kind === 'join') return flowKind(n.outer, node) === 'option' && flowKind(n.inner, node) === 'option' ? 'option' : 'list';
  return 'list';
}

/** a, b, c, ... */
export const argName = (i: number) => (i < 26 ? String.fromCharCode(97 + i) : `arg${i + 1}`);

export const refKey = (r: Ref) => `${r.node}.${r.port}`;
