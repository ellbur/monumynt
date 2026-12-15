// When a flow has to be walked twice, the second pass reads what the first
// one saved instead of working it out again.
//
// The problem. Take "each order's share of the total cost". The total needs
// every cost, so the loop over orders must finish before any share can be
// worked out, and a second loop does the shares. That second loop needs each
// order's cost again. The diagram has ONE cost node per order: it is
// dataflow, so the value exists once and is used twice. Working it out a
// second time is not what the diagram says.
//
// What this does. It rewrites the program so the second pass is a flow of
// its own, opened from a list the first pass filled:
//
//   - The first pass saves, once per step, the values the second pass needs
//     and that it worked out anyway. One value: a plain list of it. Several:
//     a list of small records, one per step.
//   - The second pass walks that list. "Run the loop again and see the
//     values from last time" is exactly a loop over what was saved, in the
//     same order.
//   - A flow inside the flow is treated the same way, one level down: its
//     saved list is one of the values the outer step saves.
//   - Nothing is saved for its own sake. A value only the second pass needs
//     is worked out there, from saved values. If all it needs is the element,
//     the original list is simply walked again: that list is the storage.
//   - If the program already collects exactly the value to be saved, that
//     list is used and no new one is made.
//
// The result is an ordinary program in which no collect feeds back into its
// own flow, so when compile.ts writes the code every flow is one loop.
// (compile.ts finds the flows that need this, one at a time, outermost
// first, and calls `replay` for each until none is left.)
// Two flows that came from one this way are *aligned*: the same steps in the
// same order. Here that is true by construction and nothing checks it.

import type { Analysis, FlowId } from './analyze.js';
import { inputRefs, refKey, type Node, type NodeId, type NodeOf, type Program, type Ref } from './program.js';

type Collect = NodeOf<'collect'>;

/** One flow in one loop body whose collects cannot all share a loop. */
export interface Split {
  /** How many flows the body is inside; the flow sits at this index of its values' stacks. */
  depth: number;
  flow: FlowId;
  /** Collects that go in the first loop. */
  early: Collect[];
  /** Collects that have to wait for a finished list from the first loop. */
  late: Collect[];
}

/** What the compiler remembers about the nodes it made. */
export interface Made {
  /** A made node that stands for an original one, and takes its variable name. */
  aliasOf: Map<NodeId, NodeId>;
  /** An uncollect over a list of one saved value per step, and the node that value came from. */
  elementIs: Map<NodeId, NodeId>;
  /** Uncollects that walk values a first loop saved (rather than a list the program asked to walk). */
  reads: Set<NodeId>;
  /** Lists introduced to carry values from one pass to the next. */
  saved: Set<NodeId>;
  /** Per uncollect that walks saved records: the field reads that unpack a record. */
  fields: Map<NodeId, Array<{ key: string; node: NodeId; at: number }>>;
  /** The same, from the field read's side. */
  fieldOf: Map<NodeId, { uncollect: NodeId; key: string; at: number }>;
  count: number;
}

export const nothingMade = (): Made => ({ aliasOf: new Map(), elementIs: new Map(), reads: new Set(), saved: new Set(), fields: new Map(), fieldOf: new Map(), count: 0 });

/** How the second pass walks a flow: over the original list again, or over what the first pass saved. */
type Shape = { kind: 'again' } | { kind: 'saved'; list: Ref; values: Ref[] };

/**
 * Rewrites the program so the late collects of `split` read a flow of their
 * own. `nameOf` gives the variable name a node will have: saved records use
 * it for their keys, so `{ order, cost }` can be written and read back as is.
 */
export function replay(a: Analysis, split: Split, made: Made, nameOf: (n: Node, find: (id: NodeId) => Node) => string): Program {
  const d = split.depth;
  const inside = (r: Ref) => a.stack(r).length > d;
  const flowStack = (h: FlowId) => a.flowWire({ node: h, port: 'flow' }).stack;
  /** The flow just outside `h`, unless that is outside this loop. */
  const parentOf = (h: FlowId) => (flowStack(h).length - 1 > d ? flowStack(h)[flowStack(h).length - 2] : undefined);
  /** The flows a collect walks from this body's loop inward (`below`: leaving out the loop itself). */
  const walked = (k: Collect, below: boolean) => {
    const wire = a.flowWire(k.flow);
    return wire.stack.slice(Math.max(wire.outside, below ? d + 1 : d));
  };

  const added: Node[] = [];
  const addedById = new Map<NodeId, Node>();
  const add = <N extends Node>(n: N): N => (added.push(n), addedById.set(n.id, n), n);
  const newId = (kind: string) => `${kind}#${++made.count}`;
  const find = (id: NodeId) => addedById.get(id) ?? a.node(id);
  const nodeOf = (r: Ref) => find(r.node);
  const name = (r: Ref) => nameOf(nodeOf(r), find);

  // 1. What the first pass works out anyway.
  const earlyValues = new Set<string>();
  const earlyFlows = new Set<FlowId>([split.flow]);
  const markEarly = (r: Ref) => {
    if (!inside(r) || earlyValues.has(refKey(r))) return;
    earlyValues.add(refKey(r));
    const n = a.node(r.node);
    if (n.kind === 'op') n.args.forEach(markEarly);
    else if (n.kind === 'collect') markEarlyCollect(n);
  };
  const markEarlyCollect = (k: Collect) => {
    for (const h of walked(k, false)) {
      earlyFlows.add(h);
      markEarly(a.uncollect(h).source);
    }
    markEarly(k.value);
  };
  split.early.forEach(markEarlyCollect);
  const isEarly = (r: Ref) => {
    const n = a.node(r.node);
    return n.kind === 'uncollect' ? earlyFlows.has(n.id) : earlyValues.has(refKey(r));
  };

  // 2. What the second pass needs of it. Walking back from the late collects:
  //    a value the first pass has is saved, at the level of its innermost
  //    flow; anything else will be worked out in the second pass, so its own
  //    inputs are needed in turn.
  const savedAt = new Map<FlowId, Ref[]>();
  const lateFlows = new Set<FlowId>([split.flow]);
  const save = (h: FlowId, r: Ref) => {
    const list = savedAt.get(h) ?? [];
    savedAt.set(h, list);
    if (!list.some((x) => refKey(x) === refKey(r))) list.push(r);
  };
  const seen = new Set<string>();
  const need = (r: Ref) => {
    if (!inside(r) || seen.has(refKey(r))) return;
    seen.add(refKey(r));
    const stack = a.stack(r);
    if (isEarly(r)) return save(stack[stack.length - 1], r);
    const n = a.node(r.node);
    if (n.kind === 'op') n.args.forEach(need);
    else if (n.kind === 'collect') needCollect(n);
    // otherwise the element of a flow only the second pass walks
  };
  const needCollect = (k: Collect) => {
    need(k.value);
    for (const h of walked(k, true)) lateFlows.add(h);
  };
  split.late.forEach(needCollect);

  // 3. Decide, flow by flow, how the second pass walks it. A flow is taken
  //    only after everything downstream of it and everything inside it, so
  //    by then all that will ever be saved at its level is known: deciding a
  //    flow only ever adds needs upstream of it, or to the flow around it.
  const order = dependencyOrder(a.program);
  const shapes = new Map<FlowId, Shape>();
  const savedIn = new Map<string, FlowId>();
  const flows = a.program.nodes.filter((n) => n.kind === 'uncollect').sort((x, y) => order.get(y.id)! - order.get(x.id)!);
  for (const u of flows) {
    const h = u.id;
    if (!lateFlows.has(h)) continue;
    const values = savedAt.get(h) ?? [];
    // Nothing saved but (at most) the element: walk the original list again.
    if (!earlyFlows.has(h) || values.every((v) => v.node === h)) {
      shapes.set(h, { kind: 'again' });
      need(u.source);
      continue;
    }
    const list = savedList(h, values);
    shapes.set(h, { kind: 'saved', list, values });
    for (const v of values) savedIn.set(refKey(v), h);
    const p = parentOf(h);
    if (p) save(p, list); // the inner list is one more value of the outer step
  }

  /** The list the first pass fills for flow `h`: an existing collect of exactly this, or a new one. */
  function savedList(h: FlowId, values: Ref[]): Ref {
    const flow = { node: h, port: 'flow' };
    if (values.length === 1) {
      const has = a.program.nodes.find((n) => n.kind === 'collect' && refKey(n.flow) === refKey(flow) && refKey(n.value) === refKey(values[0]));
      if (has) return { node: has.id, port: 'out' };
    }
    let value = values[0];
    if (values.length > 1) {
      const record = add({ id: newId('op'), kind: 'op', op: { kind: 'object', keys: values.map(name) }, args: values });
      value = { node: record.id, port: 'out' };
    }
    const list = add({ id: newId('saved'), kind: 'collect', how: 'list', flow, value });
    made.saved.add(list.id);
    return { node: list.id, port: 'out' };
  }

  // 4. Build the second pass: a copy of what it needs, on flows of its own.
  const lateFlowId = new Map<FlowId, NodeId>();
  const lateFlow = (h: FlowId): NodeId => {
    const had = lateFlowId.get(h);
    if (had) return had;
    const u = a.uncollect(h), shape = shapes.get(h)!, p = parentOf(h);
    const id = newId('uncollect');
    lateFlowId.set(h, id);
    const within = p ? { node: lateFlow(p), port: 'flow' } : shape.kind === 'again' ? u.within : undefined;
    const source = shape.kind === 'again' ? late(u.source) : p ? late(shape.list) : shape.list;
    add({ id, kind: 'uncollect', flow: u.flow, source, ...(within ? { within } : {}) });
    if (shape.kind === 'saved' || made.reads.has(h)) made.reads.add(id);
    if (shape.kind === 'again') made.aliasOf.set(id, h); // the same element, under the same name
    else if (shape.values.length === 1) made.elementIs.set(id, shape.values[0].node); // one saved value per step: the element *is* that value
    return id;
  };

  const lateValue = new Map<string, Ref>();
  /** The second pass's version of a value. */
  const late = (r: Ref): Ref => {
    const isAdded = addedById.has(r.node);
    if (!isAdded && !inside(r)) return r;
    const had = lateValue.get(refKey(r));
    if (had) return had;
    const made_ = build(r);
    lateValue.set(refKey(r), made_);
    return made_;
  };
  const build = (r: Ref): Ref => {
    const h = savedIn.get(refKey(r));
    if (h !== undefined) {
      const shape = shapes.get(h) as Extract<Shape, { kind: 'saved' }>;
      const el = { node: lateFlow(h), port: 'el' };
      if (shape.values.length === 1) return el;
      const key = name(r);
      const read = add({ id: newId('op'), kind: 'op', op: { kind: 'field', name: key }, args: [el] });
      made.aliasOf.set(read.id, r.node);
      field(el.node, key, read.id, shape.values.findIndex((v) => refKey(v) === refKey(r)));
      return { node: read.id, port: 'out' };
    }
    const n = a.node(r.node);
    switch (n.kind) {
      case 'uncollect':
        return { node: lateFlow(n.id), port: 'el' };
      case 'op': {
        const copy = add({ id: newId('op'), kind: 'op', op: n.op, args: n.args.map(late) });
        made.aliasOf.set(copy.id, n.id);
        // a field read that unpacked a saved record still does, on the list walked again
        const was = made.fieldOf.get(n.id);
        if (was && copy.args[0].node === lateFlowId.get(was.uncollect)) field(copy.args[0].node, was.key, copy.id, was.at);
        return { node: copy.id, port: 'out' };
      }
      case 'collect': {
        const copy = add({ id: newId(made.saved.has(n.id) ? 'saved' : 'collect'), kind: 'collect', how: n.how, flow: lateWire(n.flow), value: late(n.value) });
        made.aliasOf.set(copy.id, n.id);
        if (made.saved.has(n.id)) made.saved.add(copy.id);
        return { node: copy.id, port: 'out' };
      }
      default:
        throw new Error(`replay: ${n.id} cannot be inside a flow`);
    }
  };
  /** Notes that `node` reads field `key` (the record's `at`-th) of the records `uncollect` walks. */
  const field = (uncollect: NodeId, key: string, node: NodeId, at: number) => {
    if (!made.fields.has(uncollect)) made.fields.set(uncollect, []);
    made.fields.get(uncollect)!.push({ key, node, at });
    made.fieldOf.set(node, { uncollect, key, at });
  };

  const lateWires = new Map<string, Ref>();
  /** The second pass's version of a flow wire. */
  const lateWire = (r: Ref): Ref => {
    if (a.flowWire(r).stack.length <= d) return r; // a flow around this loop: unchanged
    const had = lateWires.get(refKey(r));
    if (had) return had;
    const n = a.node(r.node);
    const wire = n.kind === 'join' ? { node: add({ id: newId('join'), kind: 'join', outer: lateWire(n.outer), inner: lateWire(n.inner) }).id, port: 'out' } : { node: lateFlow(n.id), port: 'flow' };
    lateWires.set(refKey(r), wire);
    return wire;
  };

  const moved = new Map<NodeId, Node>(split.late.map((k) => [k.id, { ...k, flow: lateWire(k.flow), value: late(k.value) }]));
  return { ...a.program, nodes: [...a.program.nodes.map((n) => moved.get(n.id) ?? n), ...added] };
}

/** A number per node, larger than those of everything the node depends on. */
function dependencyOrder(program: Program): Map<NodeId, number> {
  const byId = new Map(program.nodes.map((n) => [n.id, n]));
  const order = new Map<NodeId, number>();
  let next = 0;
  const visit = (id: NodeId) => {
    if (order.has(id)) return;
    order.set(id, -1);
    for (const i of inputRefs(byId.get(id)!)) visit(i.ref.node);
    order.set(id, next++);
  };
  program.nodes.forEach((n) => visit(n.id));
  return order;
}
