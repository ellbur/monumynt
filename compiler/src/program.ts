// The encoding of a Monumynt program: a set of nodes joined by wires, plus
// the named outputs. Plain data, no functions, so a program can be built,
// printed, compared and stored as it is.
//
// A wire is not stored as a thing of its own. Each node lists where its
// inputs come from, as a Ref to an output port of another node. One output
// port may feed any number of inputs: that is one wire, fanned out.
//
// Every output port is a value port, a flow port or a case port (see
// `outputPorts`). There are two kinds of flow so far, the iter flow and the
// option flow, and two kinds of case split.
//
// A flow is control, not data. It has no encoding of its own: an uncollect
// and a collect together say how to build the code between them. So a kind
// of flow does not come with a type of value. An uncollect says how it
// gets a flow out of a value (a list, a value that may be null), a collect
// says what it makes of the flow, and one kind of flow can have several of
// each. (Decided 2026-12-17: "we don't need an option type to have an
// option flow"; "there doesn't have to be one default collect for a given
// flow".)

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
 *   iter     any number of steps, one after another
 *   option   one step or none: what something that can fail gives
 *
 * The two are kept apart although an option flow steps like an iter flow
 * of one step at most: they mean different things to a reader.
 */
export type FlowKind = 'iter' | 'option';

/**
 * How an uncollect gets a flow out of a value.
 *   list       an iter flow, one step per entry of a list
 *   nullable   an option flow: one step if the value is there, none if it
 *              is missing. "Missing" is JavaScript's `null` or `undefined`;
 *              any other value is there, `0`, `''` and `false` included.
 */
export type Opener = 'list' | 'nullable';

/**
 * What a collect makes of a flow.
 *   list       of an iter flow: the value of every step, in a list
 *   nullable   of an option flow: the value if the flow took its step, and
 *              `null` if it did not. If the value is itself `null`, the
 *              two cannot be told apart afterwards: that is what this
 *              collect does, and one reason it is not the only one wanted.
 */
export type Closer = 'list' | 'nullable';

/**
 * Which steps a collect beside a stop takes: those `before` the step that
 * stopped the flow, or `through` it (that step too). If nothing stopped the
 * flow, both are every step.
 */
export type Steps = 'before' | 'through';

/** The case of a stop for a flow that ran to its end. */
export const DONE = 'done';

/** Whether a value is there, as a nullable uncollect takes it. */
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
   * value wire that stands for each element). `from` says how: a list is
   * opened into an iter flow; a value that may be null is opened into an
   * option flow, and `el` is then that same value, known to be there.
   *
   * `within` names a flow (or a case) this one is nested inside. It is only
   * needed when the source does not already sit there: opening two unrelated
   * lists gives two unrelated flows, and `within` is how the program says
   * which one is the inner loop. `name` names the element.
   */
  | { id: NodeId; kind: 'uncollect'; from: Opener; source: Ref; within?: Ref; name?: string }
  /**
   * Closes a flow. `how` says what comes out (see `Closer`): a list, of an
   * iter flow; the value or `null`, of an option flow. Port: `out`.
   *
   * `steps` is only for a list collect of the flow a `stop` hands on, and
   * makes it one of the collects that sit beside the stop: the list of the
   * steps `before` the one that stopped the flow, or of the steps `through`
   * it. Either list is there whichever way the flow ended. Without `steps`
   * a collect of that flow is an ordinary one: the whole list, which only
   * exists in the case where nothing stopped the flow (the stop's `done`).
   */
  | { id: NodeId; kind: 'collect'; how: Closer; flow: Ref; value: Ref; steps?: Steps; name?: string }
  /**
   * Two nested flows become one. No values take part. Port: `out` (a flow).
   * Two option flows make an option flow. With an iter flow on either side
   * the result is an iter flow: an iter flow with an option flow inside it
   * keeps only the steps where the value was there, which is filtering.
   */
  | { id: NodeId; kind: 'join'; outer: Ref; inner: Ref }
  /**
   * Two nested flows change places: the inner one comes out as the outer.
   * No values take part. Ports: `outside` (the flow that came in as the
   * inner one, now around the other) and `inside` (the flow that came in
   * as the outer one, now within it).
   *
   * So far one commute is built: an option flow taken out of the iter flow
   * it was opened in. The option flow that comes out takes its step when
   * the inner one took a step on every step of the iter flow, and none if
   * any step went without. Inside it the iter flow is the one that went
   * in, steps and values unchanged: a wire that was in both flows is in
   * both still, and is collected through `inside`. "Every line has a
   * number: the list of them. Any line without: nothing."
   *
   * The steps after the first one that went without are never looked at:
   * this is a loop that stops early. `name` names the yes/no the compiled
   * code keeps for "every step had one".
   */
  | { id: NodeId; kind: 'commute'; outer: Ref; inner: Ref; name?: string }
  /**
   * Stops an iter flow early: a crossing out of the loop. Each entry of
   * `stops` is a case that ends the flow at the first step it comes up on,
   * with the values that leave the loop with it: those are the values of
   * that one step. A step that is in none of the cases goes on to the next.
   * If two of the cases come up on the same step, the one written first
   * wins (left to right on the crossing).
   *
   * Ports: `flow`, the flow as far as it got (collected `before` or
   * `through` the stop: see `collect`); per entry a case port
   * (`casePort(name)`, "the flow stopped on this") with one value port per
   * value (`stopPort(name, i)`); and the case port `casePort('done')`, for
   * a flow that ran to its end. The cases are those of one new split,
   * outside the flow: a merge closes them all, `done` included.
   *
   * A stop of the `flow` of another stop is subordinate to it: it only
   * happens at all in the first one's `done` case.
   *
   * `name` names the variable the compiled code keeps the outcome in.
   */
  | { id: NodeId; kind: 'stop'; flow: Ref; stops: Array<{ name: string; case: Ref; values: Ref[] }>; name?: string }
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

/** The name of a stop's value port: the `i`th value that leaves with the case `name`. */
export const stopPort = (name: string, i: number) => `${name}.${i}`;

/** The cases a split or a stop gives, in order. A stop's are its own, then `done`. */
export const casesOfNode = (node: NodeOf<'split'> | NodeOf<'stop'>): string[] => (node.kind === 'split' ? casesOf(node.how) : [...node.stops.map((s) => s.name), DONE]);

/** The output ports of a node, left to right as they are drawn. */
export function outputPorts(node: Node): Array<{ port: string; kind: PortKind }> {
  switch (node.kind) {
    case 'uncollect':
      return [{ port: 'flow', kind: 'flow' }, { port: 'el', kind: 'value' }];
    case 'join':
      return [{ port: 'out', kind: 'flow' }];
    case 'commute':
      return [{ port: 'outside', kind: 'flow' }, { port: 'inside', kind: 'flow' }];
    case 'split':
      return casesOf(node.how).flatMap((name) => [
        ...(node.how.kind === 'tagged' ? [{ port: name, kind: 'value' as const }] : []),
        { port: casePort(name), kind: 'case' as const },
      ]);
    case 'stop':
      return [
        ...node.stops.flatMap((s) => [...s.values.map((_, i) => ({ port: stopPort(s.name, i), kind: 'value' as const })), { port: casePort(s.name), kind: 'case' as const }]),
        { port: 'flow', kind: 'flow' as const },
        { port: casePort(DONE), kind: 'case' as const },
      ];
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
    case 'commute':
      return [{ name: 'outer', ref: node.outer, kind: 'flow' }, { name: 'inner', ref: node.inner, kind: 'flow' }];
    case 'stop':
      return [
        { name: 'f', ref: node.flow, kind: 'flow' as const },
        ...node.stops.flatMap((s, i) => [...s.values.map((ref, j) => ({ name: `v${i}_${j}`, ref, kind: 'value' as const })), { name: `c${i}`, ref: s.case, kind: 'case' as const }]),
      ];
  }
}

/**
 * The kind of flow on a flow wire: what the uncollect opened, and for a
 * join an iter flow unless both sides are option flows. A commute hands
 * its two flows on as the kinds they were.
 */
export function flowKind(ref: Ref, node: (id: NodeId) => Node | undefined): FlowKind {
  const n = node(ref.node);
  if (n?.kind === 'uncollect') return n.from === 'nullable' ? 'option' : 'iter';
  if (n?.kind === 'commute') return flowKind(ref.port === 'outside' ? n.inner : n.outer, node);
  if (n?.kind === 'stop') return flowKind(n.flow, node);
  if (n?.kind === 'join') return flowKind(n.outer, node) === 'option' && flowKind(n.inner, node) === 'option' ? 'option' : 'iter';
  return 'iter';
}

/** a, b, c, ... */
export const argName = (i: number) => (i < 26 ? String.fromCharCode(97 + i) : `arg${i + 1}`);

export const refKey = (r: Ref) => `${r.node}.${r.port}`;
