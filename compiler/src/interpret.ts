// A reference interpreter: the meaning of a program, written the slow and
// obvious way, to check the compiler against.
//
// It reads a value by walking back along its wires. A collect runs its own
// loops over the flows it covers, every time it is asked. Nothing is shared
// or placed, which is the point: the compiler makes all its choices about
// where statements go, and this makes none.

import { analyze, type FlowId } from './analyze.js';
import type { Json, NodeOf, Op, Program, Ref } from './program.js';

/** Functions that `call` ops may name, beyond JavaScript's globals. */
export type Externs = Record<string, unknown>;

function apply(op: Op, args: any[], externs: Externs): any {
  switch (op.kind) {
    case 'binary': {
      const [a, b] = args;
      switch (op.operator) {
        case '+': return a + b;
        case '-': return a - b;
        case '*': return a * b;
        case '/': return a / b;
        case '%': return a % b;
        case '**': return a ** b;
        case '===': return a === b;
        case '!==': return a !== b;
        case '<': return a < b;
        case '<=': return a <= b;
        case '>': return a > b;
        case '>=': return a >= b;
        case '&&': return a && b;
        case '||': return a || b;
        case '??': return a ?? b;
      }
    }
    case 'unary':
      return op.operator === '-' ? -args[0] : !args[0];
    case 'call': {
      const [first, ...rest] = op.fn.split('.');
      let owner: any = undefined;
      let fn: any = first in externs ? externs[first] : (globalThis as any)[first];
      for (const name of rest) {
        owner = fn;
        fn = fn[name];
      }
      return fn.apply(owner, args);
    }
    case 'method':
      return args[0][op.name](...args.slice(1));
    case 'field':
      return args[0][op.name];
    case 'index':
      return args[0][args[1]];
    case 'array':
      return [...args];
    case 'object':
      return Object.fromEntries(op.keys.map((k, i) => [k, args[i]]));
  }
}

/** Runs a program on the given inputs and returns its outputs by name. */
export function interpret(
  program: Program,
  inputs: Record<string, Json>,
  externs: Externs = {},
  /** Told each time an op is worked out, and in which step of its flows: `step` is the position in each, outermost first. */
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
        watch?.(n.id, a.stack(r).map((f) => positions.get(elements)?.get(f)).join(','));
        return apply(n.op, n.args.map((x) => value(x, elements)), externs);
      case 'uncollect':
        return elements.get(n.id);
      case 'collect':
        return collect(n, elements);
      case 'join':
        throw new Error('a join has no value');
    }
  };

  const collect = (k: NodeOf<'collect'>, elements: Map<FlowId, any>): any[] => {
    const wire = a.flowWire(k.flow);
    const out: any[] = [];
    /** Walks the flows the wire covers, outermost first, and gathers the value at the bottom. */
    const walk = (i: number, els: Map<FlowId, any>) => {
      if (i === wire.stack.length) return void out.push(value(k.value, els));
      const flow = wire.stack[i];
      let at = 0;
      for (const el of value(a.uncollect(flow).source, els)) {
        const inner = new Map(els).set(flow, el);
        positions.set(inner, new Map(positions.get(els)).set(flow, at++));
        walk(i + 1, inner);
      }
    };
    walk(wire.outside, elements);
    return out;
  };

  return Object.fromEntries(program.outputs.map((o) => [o.name, value(o.value, new Map())]));
}
