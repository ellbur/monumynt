// Program -> diagram, written in the diagram syntax of render/ (see
// render/README.md, "Diagram syntax"). The text can be pasted into a design
// doc as a ```diagram block, or turned into SVG with render/'s parser and
// layout (scripts/examples.ts does that).
//
// Each node becomes one drawn node and each output port one wire:
//
//   input       a label at the top of its wire
//   output      a label at the bottom of its wire
//   const       a small box, or folded into the op that uses it ("× 9")
//   op          a box
//   uncollect   an opening bracket: the flow leaves from its left leg. One
//               opened `within` another flow has a dotted line from that
//               flow, in its colour: a relationship, not a wire
//   collect     a closing bracket
//               (of an option flow, the same two brackets, with "nullable"
//               in the name beside them: how an option flow should look
//               different from an iter flow is not settled)
//   join        the join symbol
//   commute     the commute symbol: the two flows cross over. It sits beside
//               the values, which do not pass through it
//   stop        a barrier the flow and each stopping case cross, with the
//               values that leave with the case just left of it. Below it
//               the values and cases are outside the loop, and the flow
//               goes on, to the right of them, as far as it got
//   collect beside a stop
//               a barrier that closes the flow the stop hands on: "list
//               before" or "list through". The first of them (or a plain
//               "close", if there is none) also gives the `done` case, for
//               a flow that ran to its end. A stop of the flow another
//               stop hands on is labelled "then": it is subordinate
//   split       a box naming the cases, left to right. Under it each case
//               has its case wire, with the case's value (if it has one)
//               just left of it
//   merge       the cases' values running into one, each case wire ending
//               beside its value
//
// Left to right carries meaning in the language: a flow wire sits left of
// the values in it. The `order` lines at the end ask the layout for that.

import { analyze, isPrefix } from './analyze.js';
import { casesOf } from './ops.js';
import { casesOfNode } from './program.js';
import { argName, caseOfPort, casePort, DONE, inputRefs, outputPorts, refKey, type BinaryOperator, type Json, type Node, type NodeOf, type Program, type Ref } from './program.js';

const SYMBOL: Partial<Record<BinaryOperator, string>> = { '*': '×', '/': '÷', '-': '−', '===': '=', '!==': '≠', '<=': '≤', '>=': '≥' };

const quote = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const show = (v: Json) => (typeof v === 'string' ? `'${v}'` : JSON.stringify(v));

export interface DiagramOptions {
  /** Ask the layout to keep each flow wire left of the values in it (default true). */
  order?: boolean;
}

export function toDiagram(program: Program, options: DiagramOptions = {}): string {
  const a = analyze(program);
  const lines: string[] = [];

  // Every place a wire ends: node inputs first, then program outputs.
  // (`within` is not a wire end: it is drawn as a dotted line, further down.)
  const uses = new Map<string, Array<{ node: Node; input: string }>>();
  for (const n of program.nodes)
    for (const i of inputRefs(n)) {
      if ((n.kind === 'uncollect' || n.kind === 'split') && i.name === 'within') continue;
      const k = refKey(i.ref);
      if (!uses.has(k)) uses.set(k, []);
      uses.get(k)!.push({ node: n, input: i.name });
    }
  const outputsOf = (r: Ref) => program.outputs.filter((o) => refKey(o.value) === refKey(r));

  // Node ids are used as they are when the syntax allows, so the diagram text reads like the program.
  const WORDS = new Set(['barrier', 'order', 'wire', 'unordered']);
  const ids = new Map<string, string>();
  const taken = new Set<string>();
  for (const n of program.nodes) {
    let id = /^[A-Za-z0-9_]+$/.test(n.id) && !WORDS.has(n.id) ? n.id : `n${ids.size + 1}`;
    while (taken.has(id)) id += '_';
    taken.add(id);
    ids.set(n.id, id);
  }
  const id = (n: string) => ids.get(n)!;
  /** A split's output port as the diagram names it: `v0`, `c0` for the first case's value and case. */
  const port = (r: Ref): string => {
    const n = a.node(r.node);
    // (a commute's outputs go by the input they carry on: `inner'` is the flow that came in as `inner`, now outside)
    if (n.kind === 'commute') return r.port === 'outside' ? "inner'" : "outer'";
    if (n.kind === 'stop') {
      // (a stop's outputs go by the input they carry on: `c0'` is the case that came in as `c0`, now outside the loop)
      if (r.port === 'flow') return "f'";
      const at = n.stops.findIndex((s) => r.port === casePort(s.name));
      if (at >= 0) return `c${at}'`;
      const of = n.stops.findIndex((s) => r.port.startsWith(`${s.name}.`));
      return `v${of}_${r.port.slice(n.stops[of].name.length + 1)}'`;
    }
    if (n.kind !== 'split') return r.port;
    const names = casesOf(n.how);
    return r.port.endsWith('.case') && names.includes(caseOfPort(r.port)) ? `c${names.indexOf(caseOfPort(r.port))}` : `v${names.indexOf(r.port)}`;
  };
  const splitOf = (m: NodeOf<'merge'>) => a.node(m.arms[0].case.node) as NodeOf<'split'> | NodeOf<'stop'>;
  /** The collects that sit beside a stop, by stop: each is drawn as a barrier closing the flow the stop hands on. */
  const beside = new Map<string, NodeOf<'collect'>[]>();
  for (const n of program.nodes) if (n.kind === 'collect' && n.steps) beside.set(n.flow.node, [...(beside.get(n.flow.node) ?? []), n]);
  /** Where a stop's `done` case wire starts: the first barrier that closes its flow, or a "close" drawn for the purpose. */
  const closer = (stop: string) => (beside.has(stop) ? id(beside.get(stop)![0].id) : `${id(stop)}_close`);
  /** The start of a wire, as the diagram names it. */
  const start = (r: Ref): string => {
    const n = a.node(r.node);
    if (n.kind === 'input') return quote(n.name);
    if (n.kind === 'stop' && r.port === casePort(DONE)) return `${closer(n.id)}.done`;
    return `${id(n.id)}.${port(r)}`;
  };

  // A plain constant that feeds one op is written into that op's label instead of being drawn.
  const folded = (r: Ref): Json | undefined => {
    const n = a.node(r.node);
    if (n.kind !== 'const' || n.name || (n.value !== null && typeof n.value === 'object')) return undefined;
    const ends = uses.get(refKey(r)) ?? [];
    return ends.length === 1 && ends[0].node.kind === 'op' && outputsOf(r).length === 0 ? n.value : undefined;
  };
  const isFolded = (r: Ref) => folded(r) !== undefined;

  const opLabel = (n: NodeOf<'op'>): string => {
    // each argument as it shows in the label: its folded constant, or nothing (a wire comes in)
    const args = n.args.map((r) => (isFolded(r) ? show(folded(r)!) : undefined));
    const list = (xs: Array<string | undefined>) => (xs.some((x) => x !== undefined) ? xs.map((x) => x ?? '·').join(', ') : '');
    switch (n.op.kind) {
      case 'binary':
        return [args[0], SYMBOL[n.op.operator] ?? n.op.operator, args[1]].filter((x) => x !== undefined).join(' ');
      case 'unary':
        return n.op.operator === '-' ? '−' : 'not';
      case 'call':
        return list(args) ? `${n.op.fn}(${list(args)})` : n.op.fn;
      case 'sum':
        return 'sum';
      case 'method':
        return `.${n.op.name}(${list(args.slice(1))})`;
      case 'field':
        return `.${n.op.name}`;
      case 'index':
        return args[1] !== undefined ? `[${args[1]}]` : '[ ]';
      case 'array':
        return '[…]';
      case 'object':
        return `{ ${n.op.keys.join(', ')} }`;
    }
  };

  // -- Nodes ----------------------------------------------------------------
  for (const n of program.nodes) {
    switch (n.kind) {
      case 'input':
        break; // a label on its wire
      case 'const':
        if (!isFolded({ node: n.id, port: 'out' })) lines.push(`${id(n.id)} ${quote(show(n.value))} -> (out)`);
        break;
      case 'op': {
        const ports = n.args.flatMap((r, i) => (isFolded(r) ? [] : [argName(i)]));
        lines.push(`${id(n.id)} ${quote(opLabel(n))} (${ports.join(' ')}) -> (out)`);
        break;
      }
      case 'uncollect':
        lines.push(`${id(n.id)} uncollect${n.from === 'nullable' ? ' "uncollect nullable"' : ''}`);
        break;
      case 'collect':
        if (n.steps) lines.push(`barrier ${id(n.id)} "list ${n.steps}" (flow:flow el) -> (${closer(n.flow.node) === id(n.id) ? 'done:case ' : ''}out) { el -> out }`);
        else lines.push(`${id(n.id)} collect${n.how === 'nullable' ? ' "collect nullable"' : ''}`);
        break;
      case 'stop': {
        const pairs = n.stops.flatMap((s, i) => [...s.values.map((_, j) => `v${i}_${j}`), `c${i}:case`]);
        const out = pairs.map((p) => p.replace(/(:case)?$/, "'$1"));
        const links = ["f -> f'", ...pairs.map((p) => p.replace(':case', '')).map((p) => `${p} -> ${p}'`)];
        const label = `${a.flowWire(n.flow).stop ? 'then ' : ''}${n.stops.length > 1 ? 'first' : 'stop'}`;
        lines.push(`barrier ${id(n.id)} ${quote(label)} (f:flow ${pairs.join(' ')}) -> (${out.join(' ')} f':flow) { ${links.join(', ')} }`);
        if (!beside.has(n.id)) lines.push(`barrier ${closer(n.id)} "close" (flow:flow) -> (done:case) { }`);
        break;
      }
      case 'join':
        lines.push(`${id(n.id)} join`);
        break;
      case 'commute':
        lines.push(`${id(n.id)} commute`);
        break;
      case 'split': {
        const names = casesOf(n.how);
        const label = n.how.kind === 'tagged' ? `${n.how.field}: ${names.join(' | ')}` : names.join(' | ');
        const ports = names.flatMap((_, i) => [...(n.how.kind === 'tagged' ? [`v${i}`] : []), `c${i}:case`]);
        lines.push(`${id(n.id)} ${quote(label)} (in) -> (${ports.join(' ')})`);
        break;
      }
      case 'merge': {
        // arms in the split's order, so the wires between the two run straight
        const names = casesOfNode(splitOf(n));
        const arms = n.arms.map((arm, i) => ({ i, at: names.indexOf(caseOfPort(arm.case.port)) })).sort((x, y) => x.at - y.at);
        lines.push(`${id(n.id)} "merge" (${arms.map(({ i }) => `v${i} c${i}:case`).join(' ')}) -> (out) { ${arms.map(({ i }) => `v${i} -> out`).join(', ')} }`);
        break;
      }
    }
  }

  // -- Wires: one line per output port, to everything it feeds ---------------
  for (const n of program.nodes)
    for (const p of outputPorts(n)) {
      const r = { node: n.id, port: p.port };
      if (isFolded(r)) continue;
      const ends = [
        ...(uses.get(refKey(r)) ?? []).map((u) => `${id(u.node.id)}.${u.input}`),
        // (the flow a stop hands on is closed by a "close" barrier if nothing is gathered beside the stop)
        ...(n.kind === 'stop' && p.port === 'flow' && !beside.has(n.id) ? [`${closer(n.id)}.flow`] : []),
        ...outputsOf(r).map((o) => quote(o.name)),
      ];
      if (ends.length === 0) continue;
      lines.push(`${start(r)} -> ${ends.join(', ')}`);
    }

  // -- Opened within another flow: a dotted line from that flow, in its colour
  for (const n of program.nodes)
    if ((n.kind === 'uncollect' || n.kind === 'split') && n.within) {
      const kind = n.within.port.endsWith('.case') ? 'case' : 'flow';
      const to = n.kind === 'uncollect' ? `${id(n.id)}.flow` : `${id(n.id)}.in`;
      lines.push(`wire ${start(n.within)} ~~ ${to} :${kind}`, `${id(n.id)} below ${start(n.within).split('.')[0]}`);
    }

  // -- Left to right: a flow wire, then what is inside it --------------------
  if (options.order ?? true) {
    const drawn = (n: Node) => n.kind !== 'input' && !(n.kind === 'const' && isFolded({ node: n.id, port: 'out' }));
    /** The flow stack a node sits in: where its statement would go. */
    const home = (n: Node): string[] => {
      switch (n.kind) {
        case 'uncollect':
          return a.flowWire({ node: n.id, port: 'flow' }).stack.slice(0, -1);
        case 'join':
        case 'commute':
          return a.flowWire(n.outer).stack;
        case 'stop':
          return a.flowWire(n.flow).stack;
        case 'split':
          return a.caseWire({ node: n.id, port: outputPorts(n).find((p) => p.kind === 'case')!.port }).slice(0, -1);
        default:
          return a.stack({ node: n.id, port: 'out' });
      }
    };
    for (const u of program.nodes) {
      if (u.kind !== 'uncollect') continue;
      const stack = a.flowWire({ node: u.id, port: 'flow' }).stack;
      // The op and const boxes inside this flow, and the flows opened inside it, stay right of its wire.
      for (const n of program.nodes) {
        if (n === u || !drawn(n) || !isPrefix(stack, home(n))) continue;
        if (n.kind === 'op' || n.kind === 'const' || n.kind === 'split' || n.kind === 'merge') lines.push(`order wire ${id(u.id)}.flow < ${id(n.id)}`);
        if (n.kind === 'uncollect') lines.push(`order wire ${id(u.id)}.flow < wire ${id(n.id)}.flow`);
      }
    }
    // The same for the flow a commute took out: what is inside it stays right of its wire.
    for (const c of program.nodes) {
      if (c.kind !== 'commute') continue;
      const stack = a.flowWire({ node: c.id, port: 'outside' }).stack;
      for (const n of program.nodes) {
        if (n === c || !drawn(n) || !isPrefix(stack, home(n))) continue;
        if (n.kind === 'op' || n.kind === 'const' || n.kind === 'split' || n.kind === 'merge') lines.push(`order wire ${id(c.id)}.inner' < ${id(n.id)}`);
        if (n.kind === 'uncollect') lines.push(`order wire ${id(c.id)}.inner' < wire ${id(n.id)}.flow`);
      }
    }
    // A case wire sits right of what is inside its case.
    for (const s of program.nodes) {
      if (s.kind !== 'split') continue;
      for (const p of outputPorts(s)) {
        if (p.kind !== 'case') continue;
        const r = { node: s.id, port: p.port }, stack = a.caseWire(r);
        for (const n of program.nodes) {
          if (n === s || !drawn(n) || !isPrefix(stack, home(n))) continue;
          if (n.kind === 'op' || n.kind === 'const' || n.kind === 'split' || n.kind === 'merge') lines.push(`order ${id(n.id)} < wire ${id(s.id)}.${port(r)}`);
        }
      }
    }
  }

  return lines.join('\n') + '\n';
}
