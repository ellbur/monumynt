// A reference interpreter: the meaning of a program, written the slow and
// obvious way, to check the compiler against.
//
// It reads a value by walking back along its wires. A collect runs its own
// loops over the flows it covers, every time it is asked. (An option flow is
// walked like a list of one entry, or of none.) Nothing is shared
// or placed, which is the point: the compiler makes all its choices about
// where statements go, and this makes none.

import { analyze, type FlowId } from './analyze.js';
import { apply, caseOf, type Externs, type Json } from './ops.js';
import { caseOfPort, isThere, type NodeOf, type Program, type Ref } from './program.js';

export type { Externs };

/** Runs a program on the given inputs and returns its outputs by name. */
export function interpret(
  program: Program,
  inputs: Record<string, Json>,
  externs: Externs = {},
  /** Told each time an op (other than a sum) is worked out, and in which step of its flows: `step` is the position in each, outermost first. */
  watch?: (node: string, step: string) => void,
): Record<string, any> {
  const a = analyze(program);
  /** Where each open flow has got to, kept beside its current element. */
  const positions = new WeakMap<Map<FlowId, any>, Map<FlowId, number>>();

  /** The value on a wire, given the current element of each flow it is inside. */
  const value = (r: Ref, elements: Map<FlowId, any>): any => {
    const n = a.node(r.node);
    switch (n.kind) {
      case 'input':
        return inputs[n.name];
      case 'const':
        return n.value;
      case 'op':
        // a sum is not worked out at one step: it is gathered over the whole list
        if (n.op.kind === 'sum') return value(n.args[0], elements).reduce((total: number, x: number) => total + x, 0);
        watch?.(n.id, a.flows(a.stack(r)).map((f) => positions.get(elements)?.get(f)).join(','));
        return apply(n.op, n.args.map((x) => value(x, elements)), externs);
      case 'uncollect':
        return elements.get(n.id);
      case 'collect':
        return collect(n, elements);
      case 'join':
        throw new Error('a join has no value');
      case 'split': {
        // the value itself, which only exists on this wire when it is in the wire's case
        const whole = value(n.source, elements);
        if (caseOf(n.how, whole) !== r.port) throw new Error(`${n.id}.${r.port} was asked for, but the value is in the ${caseOf(n.how, whole)} case`);
        return whole;
      }
      case 'merge': {
        // only the arm of the case the value is in is ever looked at
        const split = a.node(n.arms[0].case.node) as NodeOf<'split'>;
        const name = caseOf(split.how, value(split.source, elements));
        return value(n.arms.find((arm) => caseOfPort(arm.case.port) === name)!.value, elements);
      }
    }
  };

  /** The steps a flow takes, as the elements they are for: a list's entries, or the one value of an option if it is there. */
  const steps = (flow: FlowId, elements: Map<FlowId, any>): any[] => {
    const u = a.uncollect(flow), source = value(u.source, elements);
    return u.from === 'nullable' ? (isThere(source) ? [source] : []) : source;
  };

  const collect = (k: NodeOf<'collect'>, elements: Map<FlowId, any>): any => {
    const wire = a.flowWire(k.flow);
    const out: any[] = [];
    /** Walks the flows the wire covers, outermost first, and gathers the value at the bottom. */
    const walk = (i: number, els: Map<FlowId, any>) => {
      if (i === wire.stack.length) return void out.push(value(k.value, els));
      const flow = wire.stack[i];
      let at = 0;
      for (const el of steps(flow, els)) {
        const inner = new Map(els).set(flow, el);
        positions.set(inner, new Map(positions.get(els)).set(flow, at++));
        walk(i + 1, inner);
      }
    };
    walk(wire.outside, elements);
    // an option flow takes one step at most: the value of that step, or nothing
    if (k.how === 'nullable') return out.length ? out[0] : null;
    return out;
  };

  return Object.fromEntries(program.outputs.map((o) => [o.name, value(o.value, new Map())]));
}
