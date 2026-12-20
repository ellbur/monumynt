// Works out, for every wire, which flows it is inside. Both transforms and
// the reference interpreter start from this.
//
// A value's *flow stack* is the list of flows it sits in, outermost first:
// the element of a list opened inside another list's flow has a stack of
// two. A stack is written as the ids of the uncollect nodes that opened the
// flows. In the compiled code the stack is exactly the nest of loops a
// statement sits in.
//
// A commute opens a flow as well: the option flow it takes out of an iter
// flow is a new flow around that one, written as the id of the commute
// node. What sits in it is what was collected through the iter flow inside
// it, and anything worked out from that.
//
// A case split adds to the stack too. What is worked out from a case's value
// is inside that case, just as an element is inside its flow, so a stack is
// really "everything this value is inside": flows and cases, outermost
// first. A case is written `split1:circle`, the split node and the case. A
// merge takes the case off again. In the compiled code a case is the branch
// of an `if` (or of `? :`) a statement belongs to.
//
// This is also where a program is checked. Problems come back as data
// (`check`), or thrown together as one ProgramError (`analyze`).

import { isIdentifier } from './ops.js';
import { caseOfPort, casePort, casesOfNode, DONE, flowKind, inputRefs, outputPorts, refKey, stopPort, type Node, type NodeId, type NodeOf, type Program, type Ref } from './program.js';

/** A flow is named by the uncollect node that opened it, or the commute node that took it out. (Stacks hold cases as well: see `isCase`.) */
export type FlowId = NodeId;

/** A case in a stack: `split1:circle`. Node ids from the builder never hold a colon. */
const caseEntry = (split: NodeId, name: string) => `${split}:${name}`;

/**
 * What a flow wire stands for: `stack` is the flow stack of a value directly
 * in this flow, and the wire covers the flows from index `outside` on. An
 * uncollect's flow covers one; joining two flows gives a wire that covers
 * both. Collecting a flow wire closes everything it covers, so the collected
 * value has the stack `stack.slice(0, outside)`.
 */
export interface FlowWire {
  stack: FlowId[];
  outside: number;
  /**
   * Only on the iter flow a commute hands back, now inside the option flow
   * it took out: the stack of what a collect of it gives, which is inside
   * that option flow. (`stack` and `outside` are as they were before the
   * commute: the same value wires are collected.)
   */
  gives?: FlowId[];
  /**
   * Only on the flow a stop hands on: the stop, and the stack of what sits
   * outside the stopped flow (where a collect `before` or `through` the
   * stop lands). `stack` and `outside` are as they were before the stop.
   */
  stop?: NodeId;
  base?: FlowId[];
}

export interface Problem {
  /** The node at fault, if there is one. */
  node?: NodeId;
  message: string;
}

export class ProgramError extends Error {
  constructor(public problems: Problem[]) {
    super(problems.map((p) => p.message).join('\n'));
    this.name = 'ProgramError';
  }
}

export interface Analysis {
  program: Program;
  node(id: NodeId): Node;
  /** Position in `program.nodes`, used to keep output in the author's order. */
  position(id: NodeId): number;
  /** The stack of a value wire: the flows and cases it is inside, outermost first. */
  stack(ref: Ref): FlowId[];
  flowWire(ref: Ref): FlowWire;
  /** The stack of a value directly in the case a case wire stands for. */
  caseWire(ref: Ref): FlowId[];
  uncollect(flow: FlowId): NodeOf<'uncollect'>;
  /** For a flow a commute took out: the commute, the iter flow it was taken out of, and the option flow it was. Nothing for any other flow. */
  commute(flow: FlowId): { node: NodeOf<'commute'>; outer: FlowId; inner: FlowId } | undefined;
  /** Whether an entry of a stack is a case rather than a flow. */
  isCase(entry: FlowId): boolean;
  /** The split and the case an entry of a stack stands for. */
  caseOf(entry: FlowId): { split: NodeOf<'split'> | NodeOf<'stop'>; name: string };
  /** The flows of a stack, without the cases: the loops a statement sits in. */
  flows(stack: FlowId[]): FlowId[];
}

export const isPrefix = (a: readonly string[], b: readonly string[]) => a.length <= b.length && a.every((x, i) => x === b[i]);


interface Result {
  analysis: Analysis;
  problems: Problem[];
}

function run(program: Program): Result {
  const problems: Problem[] = [];
  const nodes = new Map<NodeId, Node>();
  const positions = new Map<NodeId, number>();
  program.nodes.forEach((n, i) => {
    if (nodes.has(n.id)) problems.push({ node: n.id, message: `two nodes have the id ${n.id}` });
    nodes.set(n.id, n);
    positions.set(n.id, i);
  });

  // -- Names --------------------------------------------------------------
  if (!isIdentifier(program.name)) problems.push({ message: `the program's name "${program.name}" is not a JavaScript identifier` });
  const inputNames = new Set<string>();
  for (const n of program.nodes) {
    const name = n.kind === 'join' || n.kind === 'split' ? undefined : n.name;
    if (n.kind === 'stop') {
      const names = n.stops.map((s) => s.name);
      if (n.id.includes(':')) problems.push({ node: n.id, message: `${n.id}: the id of a stop may not hold a colon` });
      if (!names.length) problems.push({ node: n.id, message: `${n.id}: a stop needs at least one case to stop on` });
      if (new Set(names).size !== names.length) problems.push({ node: n.id, message: `${n.id}: two of its cases have the same name` });
      if (names.some((c) => typeof c !== 'string' || c === '' || c === DONE || /[:.]/.test(c))) problems.push({ node: n.id, message: `${n.id}: the name of a case to stop on is a string with no colon or dot in it, and not "${DONE}"` });
    }
    if (n.kind === 'commute' && n.id.includes(':')) problems.push({ node: n.id, message: `${n.id}: the id of a commute may not hold a colon` });
    if (name !== undefined && !isIdentifier(name)) problems.push({ node: n.id, message: `${n.id}: the name "${name}" is not a JavaScript identifier` });
    if (n.kind === 'input') {
      if (n.name === program.name) problems.push({ node: n.id, message: `the input ${n.name} has the program's own name` });
      if (inputNames.has(n.name)) problems.push({ node: n.id, message: `two inputs are named ${n.name}` });
      inputNames.add(n.name);
    }
    if (n.kind === 'op' && n.op.kind === 'call' && !n.op.fn.split('.').every(isIdentifier))
      problems.push({ node: n.id, message: `${n.id}: "${n.op.fn}" is not a function name or a dotted path` });
    if (n.kind === 'op' && n.op.kind === 'object' && n.op.keys.length !== n.args.length)
      problems.push({ node: n.id, message: `${n.id}: an object needs one key per argument` });
    const arity = n.kind !== 'op' ? undefined : n.op.kind === 'binary' || n.op.kind === 'index' ? 2 : n.op.kind === 'unary' || n.op.kind === 'field' || n.op.kind === 'sum' ? 1 : undefined;
    if (n.kind === 'op' && arity !== undefined && n.args.length !== arity) problems.push({ node: n.id, message: `${n.id}: takes ${arity} argument${arity === 1 ? '' : 's'}, has ${n.args.length}` });
    if (n.kind === 'op' && n.op.kind === 'method' && n.args.length < 1) problems.push({ node: n.id, message: `${n.id}: a method call needs a value to call it on` });
    if (n.kind === 'split' && n.how.kind === 'tagged') {
      const cases = n.how.cases;
      if (cases.length < 2) problems.push({ node: n.id, message: `${n.id}: a split needs at least two cases` });
      if (new Set(cases).size !== cases.length) problems.push({ node: n.id, message: `${n.id}: two cases have the same name` });
      if (cases.some((c) => typeof c !== 'string' || c === '' || c.includes(':'))) problems.push({ node: n.id, message: `${n.id}: a case name is a string with no colon in it` });
    }
  }
  const outputNames = new Set<string>();
  for (const o of program.outputs) {
    if (outputNames.has(o.name)) problems.push({ message: `two outputs are named ${o.name}` });
    outputNames.add(o.name);
  }

  // -- Wires: every input comes from a real port of the right kind ---------
  const wired = (owner: string, ref: Ref, want: 'value' | 'flow' | 'case' | 'inside'): boolean => {
    const src = nodes.get(ref.node);
    if (!src) return problems.push({ message: `${owner}: there is no node ${ref.node}` }), false;
    const port = outputPorts(src).find((p) => p.port === ref.port);
    if (!port) return problems.push({ message: `${owner}: ${ref.node} has no output port ${ref.port}` }), false;
    if (want === 'inside' ? port.kind === 'value' : port.kind !== want)
      return problems.push({ message: `${owner} needs a ${want === 'inside' ? 'flow or case' : want} wire, but ${refKey(ref)} is a ${port.kind} wire` }), false;
    return true;
  };
  const sound = new Set<NodeId>(); // nodes whose inputs are all properly wired
  for (const n of program.nodes) if (inputRefs(n).map((i) => wired(`${n.id}.${i.name}`, i.ref, i.kind)).every(Boolean)) sound.add(n.id);
  const soundOutputs = program.outputs.filter((o) => wired(`output ${o.name}`, o.value, 'value'));

  // -- Flow stacks, in dependency order -------------------------------------
  const values = new Map<string, FlowId[]>();
  const flows = new Map<string, FlowWire>();
  const cases = new Map<string, FlowId[]>();
  const caseEntries = new Map<FlowId, { split: NodeOf<'split'> | NodeOf<'stop'>; name: string }>();
  /** Per stop: the flow it stops, the stops it is subordinate to (itself last), and the cases that end the flow, as stacks. */
  const stopped = new Map<NodeId, { flow: FlowId; chain: NodeId[]; ends: FlowId[][] }>();
  /** Per node: the stops it is downstream of. */
  const after = new Map<NodeId, Set<NodeId>>();
  const commutes = new Map<FlowId, { node: NodeOf<'commute'>; outer: FlowId; inner: FlowId }>();
  const state = new Map<NodeId, 'visiting' | 'done' | 'failed'>();
  const flowName = (f: FlowId) => {
    const c = caseEntries.get(f);
    if (c) return `the ${c.name} case of ${c.split.id}`;
    const u = nodes.get(f) as NodeOf<'uncollect'> | NodeOf<'commute'>;
    return u.name ? `${f} (${u.name})` : f;
  };
  /** How to get a value out of the innermost thing it is inside. */
  const close = (f: FlowId) => (caseEntries.has(f) ? 'merge' : 'collect');

  /** The deeper of two stacks, or undefined if neither is inside the other. */
  const deeper = (a: FlowId[], b: FlowId[]) => (isPrefix(a, b) ? b : isPrefix(b, a) ? a : undefined);
  /** The two flows where unrelated stacks part ways. */
  const fork = (a: FlowId[], b: FlowId[]) => {
    let i = 0;
    while (a[i] === b[i]) i++;
    return `${flowName(a[i])} and ${flowName(b[i])}`;
  };

  const visit = (id: NodeId): boolean => {
    const st = state.get(id);
    if (st === 'done') return true;
    if (st === 'failed') return false;
    const fail = (message?: string) => {
      if (message) problems.push({ node: id, message });
      state.set(id, 'failed');
      return false;
    };
    if (st === 'visiting') return fail(`${id} depends on its own output: wires may not form a loop`);
    if (!sound.has(id)) return fail();
    state.set(id, 'visiting');
    const n = nodes.get(id)!;
    // Stops quietly if something upstream already failed, so one mistake is reported once.
    if (!inputRefs(n).map((i) => visit(i.ref.node)).every(Boolean)) return fail();
    if (state.get(id) === 'failed') return false; // found to be on a loop while visiting its inputs

    const v = (r: Ref) => values.get(refKey(r))!;
    /**
     * Whether a step of a stopped flow that did not stop it is sure to be in the case a stack ends
     * with: every other case of that split ends the flow, at this stop or one it is subordinate to.
     */
    const surelyIn = (stack: FlowId[], stop: NodeId): boolean => {
      const c = caseEntries.get(stack[stack.length - 1]);
      if (!c) return false;
      const ends = stopped.get(stop)!.chain.flatMap((s) => stopped.get(s)!.ends);
      return casesOfNode(c.split).every((name) => name === c.name || ends.some((end) => end.join(' ') === [...stack.slice(0, -1), caseEntry(c.split.id, name)].join(' ')));
    };
    const f = (r: Ref) => flows.get(refKey(r))!;
    /** The stack a `within` wire asks for: a flow wire's, or a case wire's. */
    const within = (r: Ref | undefined) => (!r ? [] : (flows.get(refKey(r))?.stack ?? cases.get(refKey(r))!));
    /** Why two stacks cannot be combined. */
    const apart = (x: FlowId[], y: FlowId[]) => {
      let i = 0;
      while (x[i] === y[i]) i++;
      const cx = caseEntries.get(x[i]), cy = caseEntries.get(y[i]);
      if (cx && cy && cx.split === cy.split) return `a value in the ${cx.name} case of ${cx.split.id} with one in the ${cy.name} case: no value is in both. Merge them first.`;
      const left = [x[i], y[i]].find((f, at) => { const c = caseEntries.get(f); return c?.split.kind === 'stop' && stopped.get(c.split.id)?.flow === [y[i], x[i]][at]; });
      if (left) return `a value that left the loop at ${caseEntries.get(left)!.split.id} with one from a step of the flow it stops. That is not built yet.`;
      const moved = [x[i], y[i]].find((f, at) => commutes.get(f)?.outer === [y[i], x[i]][at]);
      if (moved)
        return (
          `a value inside the flow ${flowName(moved)} took out with one from a step of ${flowName(commutes.get(moved)!.outer)}. ` +
          `That is not built yet: collect the per-step value through the commute first.`
        );
      return (
        `values from two flows with no nesting between them (${fork(x, y)}). ` +
        `Say which is inside the other by opening one \`within\` the other.`
      );
    };
    switch (n.kind) {
      case 'input':
      case 'const':
        values.set(`${id}.out`, []);
        break;
      case 'op': {
        let stack: FlowId[] = [];
        for (const a of n.args) {
          const d = deeper(stack, v(a));
          if (!d) return fail(`${id} combines ${apart(stack, v(a))}`);
          stack = d;
        }
        values.set(`${id}.out`, stack);
        break;
      }
      case 'uncollect': {
        const around = within(n.within);
        const base = deeper(v(n.source), around);
        if (!base) return fail(`${id}: its source and what it is opened within are in unrelated flows (${fork(v(n.source), around)})`);
        flows.set(`${id}.flow`, { stack: [...base, id], outside: base.length });
        values.set(`${id}.el`, [...base, id]);
        break;
      }
      case 'split': {
        const around = within(n.within);
        const base = deeper(v(n.source), around);
        if (!base) return fail(`${id}: its source and what it is split within are in unrelated flows (${fork(v(n.source), around)})`);
        for (const name of casesOfNode(n)) {
          const entry = caseEntry(id, name);
          caseEntries.set(entry, { split: n, name });
          cases.set(`${id}.${casePort(name)}`, [...base, entry]);
          if (n.how.kind === 'tagged') values.set(`${id}.${name}`, [...base, entry]);
        }
        break;
      }
      case 'merge': {
        if (!n.arms.length) return fail(`${id}: a merge needs an arm for each case`);
        const split = nodes.get(n.arms[0].case.node) as NodeOf<'split'> | NodeOf<'stop'>;
        if (n.arms.some((arm) => arm.case.node !== split.id)) return fail(`${id}: its arms are cases of different splits. A merge closes one split.`);
        const names = n.arms.map((arm) => caseOfPort(arm.case.port));
        const twice = names.find((name, i) => names.indexOf(name) !== i);
        if (twice !== undefined) return fail(`${id}: two arms for the ${twice} case of ${split.id}`);
        const left = casesOfNode(split).filter((name) => !names.includes(name));
        if (left.length) return fail(`${id}: no arm for the ${left.join(', ')} case${left.length > 1 ? 's' : ''} of ${split.id}`);
        for (const arm of n.arms) {
          const inCase = cases.get(refKey(arm.case))!, stack = v(arm.value);
          if (isPrefix(stack, inCase)) continue;
          const name = caseOfPort(arm.case.port);
          if (isPrefix(inCase, stack)) return fail(`${id}: the value for the ${name} case is still inside ${flowName(stack[inCase.length])}: ${close(stack[inCase.length])} that first`);
          return fail(`${id}: the value for the ${name} case is not in that case (${fork(stack, inCase)} have no nesting between them)`);
        }
        values.set(`${id}.out`, cases.get(refKey(n.arms[0].case))!.slice(0, -1));
        break;
      }
      case 'collect': {
        const wire = f(n.flow), stack = v(n.value);
        if (n.steps && (!wire.stop || n.how !== 'list')) return fail(`${id}: only a list collect of the flow a stop hands on can take the steps ${n.steps} the stop`);
        if (wire.stop) {
          // Beside a stop, or after it: what is gathered has to be there on every step that did not stop
          // the flow (and for `through`, on the one that did).
          const rest = stack.slice(wire.stack.length);
          const onEveryStep = isPrefix(stack, wire.stack) || (n.steps !== 'through' && isPrefix(wire.stack, stack) && rest.every((_, i) => surelyIn(stack.slice(0, wire.stack.length + i + 1), wire.stop!)));
          if (!onEveryStep) {
            if (isPrefix(wire.stack, stack) && rest.every((e) => caseEntries.has(e)))
              return fail(
                n.steps === 'through'
                  ? `${id}: its value is inside ${flowName(rest[0])}, and the step that stops the flow may not be in that case. Collect it before the stop, or merge first.`
                  : `${id}: its value is inside ${flowName(rest.find((_, i) => !surelyIn(stack.slice(0, wire.stack.length + i + 1), wire.stop!))!)}, and a step that does not stop the flow may be in another case. Merge first, or stop on the other cases too.`,
              );
          } else if (n.how === 'list') {
            values.set(`${id}.out`, n.steps ? wire.base! : [...wire.base!, caseEntry(wire.stop, DONE)]);
            break;
          }
        }
        if (wire.gives && isPrefix(wire.gives, stack))
          return fail(`${id}: its value is inside the flow ${flowName(wire.gives[wire.gives.length - 1])} took out, not in a step of the flow being collected. Collecting such a value once per step is not built yet.`);
        if (!isPrefix(stack, wire.stack)) {
          if (isPrefix(wire.stack, stack))
            return fail(
              `${id} closes ${flowName(wire.stack[wire.stack.length - 1])}, but its value is still inside ${flowName(stack[wire.stack.length])}. ` +
                (caseEntries.has(stack[wire.stack.length]) ? 'Merge that split first.' : 'Collect or join that inner flow first.'),
            );
          return fail(`${id}: its value is not in the flow being collected (${fork(stack, wire.stack)} have no nesting between them)`);
        }
        const kind = flowKind(n.flow, (node) => nodes.get(node));
        // (which collects close which flows; not a law of the language, only what is built so far)
        if ((n.how === 'list') !== (kind === 'iter'))
          return fail(
            n.how === 'list'
              ? `${id} is a list collect, which closes an iter flow, and this is an option flow`
              : `${id} is a nullable collect, which closes an option flow, and this is an iter flow`,
          );
        values.set(`${id}.out`, wire.gives ?? wire.stack.slice(0, wire.outside));
        break;
      }
      case 'join': {
        const outer = f(n.outer), inner = f(n.inner);
        if (outer.gives || inner.gives) return fail(`${id}: joining the flow a commute moved inside is not built yet`);
        if (outer.stop || inner.stop) return fail(`${id}: joining the flow a stop hands on is not built yet`);
        if (!isPrefix(outer.stack, inner.stack) || inner.outside !== outer.stack.length)
          return fail(`${id}: the inner flow must be opened directly inside the outer flow`);
        flows.set(`${id}.out`, { stack: inner.stack, outside: outer.outside });
        break;
      }
      case 'commute': {
        const outer = f(n.outer), inner = f(n.inner);
        if (outer.gives || inner.gives) return fail(`${id}: a commute of the flow another commute moved inside is not built yet`);
        if (outer.stop || inner.stop) return fail(`${id}: a commute of the flow a stop hands on is not built yet`);
        if (!isPrefix(outer.stack, inner.stack) || inner.outside !== outer.stack.length)
          return fail(`${id}: the inner flow must be opened directly inside the outer flow`);
        // (what is built so far, not a law of the language: one option flow, out of one iter flow)
        const kind = (r: Ref) => flowKind(r, (node) => nodes.get(node));
        if (kind(n.outer) !== 'iter' || kind(n.inner) !== 'option' || outer.stack.length - outer.outside !== 1 || inner.stack.length - inner.outside !== 1)
          return fail(`${id}: so far a commute takes one option flow out of the one iter flow it was opened in`);
        const around = outer.stack.slice(0, outer.outside);
        commutes.set(id, { node: n, outer: outer.stack[outer.outside], inner: inner.stack[inner.outside] });
        flows.set(`${id}.outside`, { stack: [...around, id], outside: around.length });
        flows.set(`${id}.inside`, { stack: inner.stack, outside: around.length, gives: [...around, id] });
        break;
      }
      case 'stop': {
        const wire = f(n.flow);
        if (wire.gives) return fail(`${id}: stopping the flow a commute moved inside is not built yet`);
        // (what is built so far, not a law of the language: one iter flow, the one its wire covers)
        if (flowKind(n.flow, (node) => nodes.get(node)) !== 'iter' || wire.stack.length - wire.outside !== 1) return fail(`${id}: so far a stop ends one iter flow, and not two joined into one`);
        const base = wire.stop ? [...wire.base!, caseEntry(wire.stop, DONE)] : wire.stack.slice(0, wire.outside);
        const ends: FlowId[][] = [];
        for (const s of n.stops) {
          const inCase = cases.get(refKey(s.case))!;
          if (!isPrefix(wire.stack, inCase) || !inCase.slice(wire.stack.length).every((e) => caseEntries.has(e)))
            return fail(`${id}: the case it stops on as ${s.name} is not a case of a step of the flow being stopped`);
          for (const value of s.values) if (!isPrefix(v(value), inCase)) return fail(`${id}: a value that leaves with ${s.name} is not a value of the step that case is in`);
          ends.push(inCase);
        }
        const above = wire.stop ? stopped.get(wire.stop)! : undefined;
        stopped.set(id, { flow: wire.stack[wire.outside], chain: [...(above?.chain ?? []), id], ends });
        for (const name of casesOfNode(n)) {
          const entry = caseEntry(id, name);
          caseEntries.set(entry, { split: n, name });
          cases.set(`${id}.${casePort(name)}`, [...base, entry]);
        }
        for (const s of n.stops) s.values.forEach((_, i) => values.set(`${id}.${stopPort(s.name, i)}`, [...base, caseEntry(id, s.name)]));
        flows.set(`${id}.flow`, { stack: wire.stack, outside: wire.outside, stop: id, base });
        break;
      }
    }
    after.set(id, new Set([...inputRefs(n).flatMap((i) => [...(after.get(i.ref.node) ?? [])]), ...(n.kind === 'stop' ? [id] : [])]));
    state.set(id, 'done');
    return true;
  };
  for (const n of program.nodes) visit(n.id);
  // What a stop hands on, used back in a step of the flow it stops: the loop would need its own result.
  for (const n of program.nodes) {
    if (state.get(n.id) !== 'done') continue;
    for (const s of after.get(n.id) ?? []) {
      if (s === n.id) continue;
      const flow = stopped.get(s)!.flow;
      const inside = outputPorts(n).some((p) => {
        const key = `${n.id}.${p.port}`;
        if (p.kind === 'flow') return n.kind !== 'stop' && flows.get(key)!.stack.includes(flow);
        return (p.kind === 'value' ? values.get(key)! : cases.get(key)!).includes(flow);
      });
      // (or gathered once per step of that flow, or leaving it with a case, from outside it)
      const fed = (r: Ref) => after.get(r.node)?.has(s) ?? false;
      const perStep =
        (n.kind === 'collect' && flows.get(refKey(n.flow))!.stack.includes(flow) && fed(n.value)) ||
        (n.kind === 'stop' && flows.get(refKey(n.flow))!.stack.includes(flow) && n.stops.some((x) => fed(x.case) || x.values.some(fed)));
      if (inside || perStep) {
        problems.push({ node: n.id, message: `${n.id} uses what ${s} hands on back in a step of the flow it stops. That is not built yet.` });
        break;
      }
    }
  }
  for (const o of soundOutputs) {
    const stack = values.get(refKey(o.value));
    if (stack?.length) problems.push({ node: o.value.node, message: `output ${o.name} is still inside ${flowName(stack[stack.length - 1])}: ${close(stack[stack.length - 1])} it first` });
  }

  const missing = (what: string): never => {
    throw new Error(`analysis has no ${what}`);
  };
  return {
    problems,
    analysis: {
      program,
      node: (id) => nodes.get(id) ?? missing(`node ${id}`),
      position: (id) => positions.get(id) ?? missing(`node ${id}`),
      stack: (ref) => values.get(refKey(ref)) ?? missing(`value wire ${refKey(ref)}`),
      flowWire: (ref) => flows.get(refKey(ref)) ?? missing(`flow wire ${refKey(ref)}`),
      caseWire: (ref) => cases.get(refKey(ref)) ?? missing(`case wire ${refKey(ref)}`),
      uncollect: (flow) => nodes.get(flow) as NodeOf<'uncollect'>,
      commute: (flow) => commutes.get(flow),
      isCase: (entry) => caseEntries.has(entry),
      caseOf: (entry) => caseEntries.get(entry) ?? missing(`case ${entry}`),
      flows: (stack) => stack.filter((entry) => !caseEntries.has(entry)),
    },
  };
}

/** Everything wrong with a program; empty if it is well formed. */
export function check(program: Program): Problem[] {
  return run(program).problems;
}

/** The analysis of a well-formed program. Throws ProgramError otherwise. */
export function analyze(program: Program): Analysis {
  const { analysis, problems } = run(program);
  if (problems.length) throw new ProgramError(problems);
  return analysis;
}
