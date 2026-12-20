// A reference interpreter: the meaning of a program, written the slow and
// obvious way, to check the compiler against.
//
// It reads a value by walking back along its wires. A collect runs its own
// loops over the flows it covers, every time it is asked. (An option flow is
// walked like a list of one entry, or of none. The option flow a commute
// takes out of an iter flow has its one entry when every step of the iter
// flow had one.) Nothing is shared
// or placed, which is the point: the compiler makes all its choices about
// where statements go, and this makes none.

import { analyze, type FlowId } from './analyze.js';
import { apply, caseOf, type Externs, type Json } from './ops.js';
import { caseOfPort, DONE, isThere, type NodeOf, type Program, type Ref } from './program.js';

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
      case 'commute':
        throw new Error(`a ${n.kind} has no value`);
      case 'stop': {
        // a value that left the loop with a case: the value of the step that stopped the flow, which
        // only exists on this wire when the flow stopped on that case
        const [name, i] = [r.port.slice(0, r.port.lastIndexOf('.')), Number(r.port.slice(r.port.lastIndexOf('.') + 1))];
        const ended = outcome(n, elements);
        if (ended.name !== name) throw new Error(`${n.id}.${r.port} was asked for, but the flow ended on ${ended.name}`);
        return value(n.stops.find((s) => s.name === name)!.values[i], ended.step!);
      }
      case 'split': {
        // the value itself, which only exists on this wire when it is in the wire's case
        const whole = value(n.source, elements);
        if (caseOf(n.how, whole) !== r.port) throw new Error(`${n.id}.${r.port} was asked for, but the value is in the ${caseOf(n.how, whole)} case`);
        return whole;
      }
      case 'merge': {
        // only the arm of the case the value is in is ever looked at
        const split = a.node(n.arms[0].case.node) as NodeOf<'split'> | NodeOf<'stop'>;
        const name = split.kind === 'stop' ? outcome(split, elements).name : caseOf(split.how, value(split.source, elements));
        return value(n.arms.find((arm) => caseOfPort(arm.case.port) === name)!.value, elements);
      }
    }
  };

  /** The same elements with one more flow at one of its steps. */
  const inStep = (elements: Map<FlowId, any>, flow: FlowId, el: any, at: number) => {
    const inner = new Map(elements).set(flow, el);
    positions.set(inner, new Map(positions.get(elements)).set(flow, at));
    return inner;
  };

  /** The steps a flow takes, as the elements they are for: a list's entries, or the one value of an option if it is there. */
  const steps = (flow: FlowId, elements: Map<FlowId, any>): any[] => {
    const c = a.commute(flow);
    if (c) {
      // The option flow a commute took out: one step if the option flow it was took a step on every
      // step of the iter flow, none otherwise. The iter flow's steps are asked in order, and none
      // after the first that went without: this is where a loop stops early.
      let at = 0;
      for (const el of steps(c.outer, elements)) if (!steps(c.inner, inStep(elements, c.outer, el, at++)).length) return [];
      return [true];
    }
    const u = a.uncollect(flow), source = value(u.source, elements);
    return u.from === 'nullable' ? (isThere(source) ? [source] : []) : source;
  };

  /** Whether a step is in the case a case wire stands for: each case the wire is inside, from the stopped flow inward, has come up. */
  const inCase = (c: Ref, flow: FlowId, els: Map<FlowId, any>): boolean => {
    const stack = a.caseWire(c);
    return stack.slice(stack.indexOf(flow) + 1).every((entry) => {
      const { split, name } = a.caseOf(entry);
      return (split.kind === 'stop' ? outcome(split, els).name : caseOf(split.how, value(split.source, els))) === name;
    });
  };

  /**
   * How a stopped flow ended: the steps are asked in order, and none after the first that is in one of
   * the stop's cases (the case written first, if it is in two). `at` is that step's place, `step` its
   * elements. A flow that ran to its end is `done`.
   */
  const outcome = (stop: NodeOf<'stop'>, elements: Map<FlowId, any>): { name: string; at?: number; step?: Map<FlowId, any> } => {
    const wire = a.flowWire(stop.flow), flow = wire.stack[wire.outside];
    let at = 0;
    for (const el of steps(flow, elements)) {
      const step = inStep(elements, flow, el, at);
      const hit = stop.stops.find((s) => inCase(s.case, flow, step));
      if (hit) return { name: hit.name, at, step };
      at++;
    }
    return { name: DONE };
  };

  const collect = (k: NodeOf<'collect'>, elements: Map<FlowId, any>): any => {
    const wire = a.flowWire(k.flow);
    if (wire.stop) {
      // of the flow a stop hands on: the steps before the one that stopped it (or through it)
      const flow = wire.stack[wire.outside], ended = outcome(a.node(wire.stop) as NodeOf<'stop'>, elements);
      const all = steps(flow, elements);
      const upTo = ended.at === undefined ? all.length : ended.at + (k.steps === 'through' ? 1 : 0);
      return all.slice(0, upTo).map((el, at) => value(k.value, inStep(elements, flow, el, at)));
    }
    const out: any[] = [];
    /** Walks the flows the wire covers, outermost first, and gathers the value at the bottom. */
    const walk = (i: number, els: Map<FlowId, any>) => {
      if (i === wire.stack.length) return void out.push(value(k.value, els));
      const flow = wire.stack[i];
      let at = 0;
      for (const el of steps(flow, els)) walk(i + 1, inStep(els, flow, el, at++));
    };
    walk(wire.outside, elements);
    // an option flow takes one step at most: the value of that step, or nothing
    if (k.how === 'nullable') return out.length ? out[0] : null;
    return out;
  };

  return Object.fromEntries(program.outputs.map((o) => [o.name, value(o.value, new Map())]));
}
