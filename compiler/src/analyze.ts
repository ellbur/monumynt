// Works out, for every wire, which flows it is inside. Both transforms and
// the reference interpreter start from this.
//
// A value's *flow stack* is the list of flows it sits in, outermost first:
// the element of a list opened inside another list's flow has a stack of
// two. A stack is written as the ids of the uncollect nodes that opened the
// flows. In the compiled code the stack is exactly the nest of loops a
// statement sits in.
//
// This is also where a program is checked. Problems come back as data
// (`check`), or thrown together as one ProgramError (`analyze`).

import { inputRefs, outputPorts, refKey, type Node, type NodeId, type NodeOf, type Program, type Ref } from './program.js';

/** A flow is named by the uncollect node that opened it. */
export type FlowId = NodeId;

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
  /** The flow stack of a value wire. */
  stack(ref: Ref): FlowId[];
  flowWire(ref: Ref): FlowWire;
  uncollect(flow: FlowId): NodeOf<'uncollect'>;
}

export const isPrefix = (a: readonly string[], b: readonly string[]) => a.length <= b.length && a.every((x, i) => x === b[i]);

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
export const isIdentifier = (s: string) => IDENT.test(s);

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
    const name = n.kind === 'join' ? undefined : n.name;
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
    const arity = n.kind !== 'op' ? undefined : n.op.kind === 'binary' || n.op.kind === 'index' ? 2 : n.op.kind === 'unary' || n.op.kind === 'field' ? 1 : undefined;
    if (n.kind === 'op' && arity !== undefined && n.args.length !== arity) problems.push({ node: n.id, message: `${n.id}: takes ${arity} argument${arity === 1 ? '' : 's'}, has ${n.args.length}` });
    if (n.kind === 'op' && n.op.kind === 'method' && n.args.length < 1) problems.push({ node: n.id, message: `${n.id}: a method call needs a value to call it on` });
  }
  const outputNames = new Set<string>();
  for (const o of program.outputs) {
    if (outputNames.has(o.name)) problems.push({ message: `two outputs are named ${o.name}` });
    outputNames.add(o.name);
  }

  // -- Wires: every input comes from a real port of the right kind ---------
  const wired = (owner: string, ref: Ref, want: 'value' | 'flow'): boolean => {
    const src = nodes.get(ref.node);
    if (!src) return problems.push({ message: `${owner}: there is no node ${ref.node}` }), false;
    const port = outputPorts(src).find((p) => p.port === ref.port);
    if (!port) return problems.push({ message: `${owner}: ${ref.node} has no output port ${ref.port}` }), false;
    if (port.kind !== want) return problems.push({ message: `${owner} needs a ${want} wire, but ${refKey(ref)} is a ${port.kind} wire` }), false;
    return true;
  };
  const sound = new Set<NodeId>(); // nodes whose inputs are all properly wired
  for (const n of program.nodes) if (inputRefs(n).map((i) => wired(`${n.id}.${i.name}`, i.ref, i.kind)).every(Boolean)) sound.add(n.id);
  const soundOutputs = program.outputs.filter((o) => wired(`output ${o.name}`, o.value, 'value'));

  // -- Flow stacks, in dependency order -------------------------------------
  const values = new Map<string, FlowId[]>();
  const flows = new Map<string, FlowWire>();
  const state = new Map<NodeId, 'visiting' | 'done' | 'failed'>();
  const flowName = (f: FlowId) => {
    const u = nodes.get(f) as NodeOf<'uncollect'>;
    return u.name ? `${f} (${u.name})` : f;
  };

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
    const f = (r: Ref) => flows.get(refKey(r))!;
    switch (n.kind) {
      case 'input':
      case 'const':
        values.set(`${id}.out`, []);
        break;
      case 'op': {
        let stack: FlowId[] = [];
        for (const a of n.args) {
          const d = deeper(stack, v(a));
          if (!d)
            return fail(
              `${id} combines values from two flows with no nesting between them (${fork(stack, v(a))}). ` +
                `Say which is the inner loop by opening one uncollect \`within\` the other's flow.`,
            );
          stack = d;
        }
        values.set(`${id}.out`, stack);
        break;
      }
      case 'uncollect': {
        const around = n.within ? f(n.within).stack : [];
        const base = deeper(v(n.source), around);
        if (!base) return fail(`${id}: its source and the flow it is opened within are in unrelated flows (${fork(v(n.source), around)})`);
        flows.set(`${id}.flow`, { stack: [...base, id], outside: base.length });
        values.set(`${id}.el`, [...base, id]);
        break;
      }
      case 'collect': {
        const wire = f(n.flow), stack = v(n.value);
        if (!isPrefix(stack, wire.stack)) {
          if (isPrefix(wire.stack, stack))
            return fail(`${id} closes ${flowName(wire.stack[wire.stack.length - 1])}, but its value is still inside ${flowName(stack[wire.stack.length])}. Collect or join that inner flow first.`);
          return fail(`${id}: its value is not in the flow being collected (${fork(stack, wire.stack)} have no nesting between them)`);
        }
        values.set(`${id}.out`, wire.stack.slice(0, wire.outside));
        break;
      }
      case 'join': {
        const outer = f(n.outer), inner = f(n.inner);
        if (!isPrefix(outer.stack, inner.stack) || inner.outside !== outer.stack.length)
          return fail(`${id}: the inner flow must be opened directly inside the outer flow`);
        flows.set(`${id}.out`, { stack: inner.stack, outside: outer.outside });
        break;
      }
    }
    state.set(id, 'done');
    return true;
  };
  for (const n of program.nodes) visit(n.id);
  for (const o of soundOutputs) {
    const stack = values.get(refKey(o.value));
    if (stack?.length) problems.push({ node: o.value.node, message: `output ${o.name} is still inside ${flowName(stack[stack.length - 1])}: collect it first` });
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
      uncollect: (flow) => nodes.get(flow) as NodeOf<'uncollect'>,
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
