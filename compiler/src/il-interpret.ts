// The meaning of the intermediate language, written the obvious way: a
// value is worked out when something asks for it, and remembered for the
// step of the block it is written in. This is the three rules of il.ts and
// nothing else. It makes no choices about how many loops there are or what
// runs before what, which is what the back end is checked against.

import type { Block, Fill, Fn, Id, Loop, Val, Yield, Def } from './il.js';
import { apply, caseOf, casesOf, type Externs, type Json } from './ops.js';

/** One step of one loop (or the single "step" of the function body). */
interface Frame {
  parent?: Frame;
  depth: number;
  /** The entry of the loop for this step, and where it comes in the list. */
  entry?: any;
  at?: number;
  /** Values already worked out for this step. */
  values: Map<Id, any>;
  /** The steps of each loop written in this block, once its list has been read. */
  steps: Map<Id, Frame[]>;
}

type Where =
  | { kind: 'param'; name: string }
  | { kind: 'def'; def: Def; depth: number }
  | { kind: 'entry'; depth: number }
  /** `loops` are the loops from the one that declares the fill down to the one its yield is written in. */
  | { kind: 'fill'; fill: Fill; depth: number; loops: Loop[]; value: Val };

const WORKING = Symbol('working');

/** Runs a function on the given inputs and returns its results by name. */
export function interpretIL(
  fn: Fn,
  inputs: Record<string, Json>,
  externs: Externs = {},
  /** Told each time a definition is worked out, and in which step: `step` is the position in each loop around it, outermost first. */
  watch?: (id: Id, step: string) => void,
): Record<string, any> {
  const where = new Map<Id, Where>();
  for (const p of fn.params) where.set(p.id, { kind: 'param', name: p.name });
  const declared = new Map<Id, { fill: Fill; depth: number }>();
  const yields: Array<{ y: Yield; path: Loop[] }> = [];
  const index = (block: Block, path: Loop[]) => {
    for (const e of block) {
      if (e.kind === 'def') where.set(e.id, { kind: 'def', def: e, depth: path.length });
      else if (e.kind === 'yield') yields.push({ y: e, path });
      else {
        where.set(e.id, { kind: 'entry', depth: path.length + 1 });
        for (const fill of e.fills) declared.set(fill.id, { fill, depth: path.length });
        index(e.body, [...path, e]);
      }
    }
  };
  index(fn.body, []);
  for (const { y, path } of yields) {
    const d = declared.get(y.to);
    if (!d) throw new Error(`a yield names ${y.to}, which no loop declares`);
    where.set(y.to, { kind: 'fill', fill: d.fill, depth: d.depth, loops: path.slice(d.depth), value: y.value });
  }

  const up = (frame: Frame, depth: number): Frame => {
    while (frame.depth > depth) frame = frame.parent!;
    return frame;
  };
  const stepOf = (frame: Frame): string => (frame.parent ? [...(frame.parent.parent ? [stepOf(frame.parent)] : []), frame.at].join(',') : '');

  /** The steps a loop takes in one step of the block it is written in. Reading its list does not run its body. */
  const stepsOf = (loop: Loop, frame: Frame): Frame[] => {
    let steps = frame.steps.get(loop.id);
    if (!steps) {
      const over = value(loop.over, frame);
      // a `maybe` loop: one step if the value is there, none if it is missing (with `when`: if it is true, if it is false)
      steps = (loop.maybe ? ((loop.when ? !over : over === null || over === undefined) ? [] : [over]) : [...over]).map((entry: any, at: number) => ({ parent: frame, depth: frame.depth + 1, entry, at, values: new Map(), steps: new Map() }));
      frame.steps.set(loop.id, steps);
    }
    return steps;
  };

  const value = (v: Val, from: Frame): any => {
    if ('lit' in v) return v.lit;
    const w = where.get(v.ref);
    if (!w) throw new Error(`nothing has the id ${v.ref}`);
    if (w.kind === 'param') return inputs[w.name];
    if (w.kind === 'entry') return up(from, w.depth).entry;
    const frame = up(from, w.depth);
    if (frame.values.has(v.ref)) {
      const had = frame.values.get(v.ref);
      if (had === WORKING) throw new Error(`${v.ref} waits on itself`);
      return had;
    }
    frame.values.set(v.ref, WORKING);
    let result: any;
    if (w.kind === 'def') {
      const { op, args } = w.def;
      if (op.kind === 'const') result = op.value;
      else if (op.kind === 'as') {
        result = value(args[0], frame);
        const shown = caseOf(op.how, op.at === undefined ? result : (result as Record<string, unknown>)[op.at]);
        if (shown !== op.case) throw new Error(`${v.ref} was asked for, but the value is in the ${shown} case`);
      } else if (op.kind === 'choose') {
        // only the argument for the case that came up is ever asked for
        const name = caseOf(op.how, value(args[0], frame));
        result = value(args[1 + casesOf(op.how).indexOf(name)], frame);
      } else if (op.kind === 'hold') {
        // not worked out: something that will work it out, in this step, when asked
        result = () => value(args[0], frame);
      } else if (op.kind === 'ask') {
        result = (value(args[0], frame) as () => unknown)();
      } else if (op.kind === 'there') {
        const asked = value(args[0], frame);
        result = asked !== null && asked !== undefined;
      } else {
        watch?.(v.ref, stepOf(frame));
        result = apply(op, args.map((a) => value(a, frame)), externs);
      }
    } else if (w.fill.how === 'every') {
      // asked in order, and no further than the first that is false
      result = stepsOf(w.loops[0], frame).every((step) => value(w.value, step));
    } else if (w.fill.how === 'first') {
      // asked in order, and no further than the first that is there
      result = w.fill.otherwise ?? null;
      for (const step of stepsOf(w.loops[0], frame)) {
        const found = value(w.value, step);
        if (found === null || found === undefined) continue;
        result = found;
        frame.values.set(`${v.ref} at`, step.at);
        break;
      }
    } else if (w.fill.how === 'before' || w.fill.how === 'through') {
      // the steps up to where the `first` fill found its value: all of them, if it found none
      value({ ref: w.fill.by! }, frame);
      const steps = stepsOf(w.loops[0], frame), at = frame.values.get(`${w.fill.by} at`) as number | undefined;
      result = steps.slice(0, at === undefined ? steps.length : at + (w.fill.how === 'through' ? 1 : 0)).map((step) => value(w.value, step));
    } else {
      const list: any[] = [];
      const walk = (i: number, f: Frame) => {
        if (i === w.loops.length) return void list.push(value(w.value, f));
        for (const step of stepsOf(w.loops[i], f)) walk(i + 1, step);
      };
      walk(0, frame);
      if (w.fill.how === 'maybe' && list.length > 1) throw new Error(`${v.ref} was yielded ${list.length} values, and can take one`);
      result = w.fill.how === 'sum' ? list.reduce((total, x) => total + x, 0) : w.fill.how === 'maybe' ? (list.length ? list[0] : null) : list;
    }
    frame.values.set(v.ref, result);
    return result;
  };

  const top: Frame = { depth: 0, values: new Map(), steps: new Map() };
  return Object.fromEntries(fn.results.map((r) => [r.name, value(r.value, top)]));
}
