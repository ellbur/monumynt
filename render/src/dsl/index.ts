// A small text syntax for diagrams, meant for writing figures in design docs.
// It describes diagrams, not programs: boxes, ports, wires, barriers,
// threads. See render/README.md ("Diagram syntax") for the full guide.
//
//   xs "[1, 2, 3]"                 # a node: id, then an optional label
//   add "+" (a b) -> (out)         # declared ports, in order; may stay empty
//   xs -> f -> sum                 # wires; ports are made as they're mentioned
//   xs -> f, g                     # fan-out
//   f.out -> add.a  :case cut "k"  # named ports; options after the wire
//   barrier j "all" {              # a barrier: one column per line
//     x -> x'
//     -> y                          # output only
//     unordered
//   }
//   f.out ~~ wire g.out "same"     # a thread (dotted), anchored at a port or a wire
//   order a < b < wire f.out       # left-to-right order
//   g below f                      # g on a lower row than f, with no wire between

import type { Edge, Graph, GraphNode, OrderConstraint, OrderRef, PortRef, Thread, ThreadAnchor } from '../model.js';
import { barrier, bracketNode, diagonalNode, symbolNode, textNode, wireLabel } from '../svg/index.js';

/** Ready-made symbols: `j join`, `c commute`, `u uncollect`, `k collect` (then an optional label). */
const PRESETS: Record<string, { inputs: PortDecl[]; outputs: PortDecl[]; links: Array<[string, string]>; bracket?: 'down' | 'up' }> = {
  join: {
    inputs: [{ id: 'outer', kind: 'flow' }, { id: 'inner', kind: 'flow' }],
    outputs: [{ id: 'out', kind: 'flow' }],
    links: [['outer', 'out'], ['inner', 'out']],
  },
  commute: {
    inputs: [{ id: 'outer', kind: 'flow' }, { id: 'inner', kind: 'flow' }],
    outputs: [{ id: "inner'", kind: 'flow' }, { id: "outer'", kind: 'flow' }],
    links: [['outer', "outer'"], ['inner', "inner'"]],
  },
  uncollect: {
    inputs: [{ id: 'in' }],
    outputs: [{ id: 'flow', kind: 'flow' }, { id: 'el' }],
    links: [['in', 'flow'], ['in', 'el']],
    bracket: 'down',
  },
  collect: {
    inputs: [{ id: 'flow', kind: 'flow' }, { id: 'el' }],
    outputs: [{ id: 'out' }],
    links: [['flow', 'out'], ['el', 'out']],
    bracket: 'up',
  },
};

export class DiagramError extends Error {
  constructor(public line: number, message: string) {
    super(`line ${line}: ${message}`);
  }
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

type Tok = { t: 'id' | 'str' | 'p'; v: string };

const ID = /^[A-Za-z0-9_][A-Za-z0-9_']*/;
const PUNCT = ['->', '~~', '~', '(', ')', '{', '}', '.', ',', ':', '<'];

function tokenize(text: string, line: number): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === ' ' || c === '\t') i++;
    else if (c === '#') break;
    else if (c === '"') {
      let s = '';
      i++;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < text.length) i++;
        s += text[i++];
      }
      if (i >= text.length) throw new DiagramError(line, 'unclosed string');
      i++;
      toks.push({ t: 'str', v: s });
    } else {
      const p = PUNCT.find((q) => text.startsWith(q, i));
      if (p) {
        toks.push({ t: 'p', v: p });
        i += p.length;
        continue;
      }
      const m = ID.exec(text.slice(i));
      if (!m) throw new DiagramError(line, `unexpected '${c}'`);
      toks.push({ t: 'id', v: m[0] });
      i += m[0].length;
    }
  }
  return toks;
}

/** A cursor over one line's tokens. */
class Line {
  i = 0;
  constructor(public toks: Tok[], public n: number) {}
  peek(k = 0): Tok | undefined {
    return this.toks[this.i + k];
  }
  is(v: string, k = 0): boolean {
    const t = this.peek(k);
    return !!t && t.t !== 'str' && t.v === v;
  }
  done(): boolean {
    return this.i >= this.toks.length;
  }
  fail(msg: string): never {
    throw new DiagramError(this.n, msg);
  }
  eat(v: string): boolean {
    if (this.is(v)) {
      this.i++;
      return true;
    }
    return false;
  }
  expect(v: string) {
    if (!this.eat(v)) this.fail(`expected '${v}'${this.peek() ? ` but found '${this.peek()!.v}'` : ' at end of line'}`);
  }
  id(what = 'a name'): string {
    const t = this.peek();
    if (!t || t.t !== 'id') this.fail(`expected ${what}${t ? ` but found '${t.v}'` : ' at end of line'}`);
    this.i++;
    return t.v;
  }
  str(): string | undefined {
    const t = this.peek();
    if (t?.t !== 'str') return undefined;
    this.i++;
    return t.v;
  }
  end() {
    if (!this.done()) this.fail(`unexpected '${this.peek()!.v}'`);
  }
}

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

interface PortDecl {
  id: string;
  kind?: string;
}
interface Endpoint {
  node: string;
  port?: string;
  /** `id "label"` inside a wire labels the node in passing. */
  label?: string;
  /** A wire-end label (`"text"`, or `~"text"` unpinned) instead of a node. */
  end?: { text: string; pinned: boolean };
}

type Stmt =
  | {
      s: 'node';
      line: number;
      id: string;
      label?: string;
      inputs?: PortDecl[];
      outputs?: PortDecl[];
      /** Drawn as a symbol: the wires inside it, [input, output] pairs. */
      links?: Array<[string, string]>;
      /** Drawn as a bracket (uncollect / collect), with extra wires passing through beside the value. */
      bracket?: { open: 'down' | 'up'; flow: PortDecl; through: Array<[PortDecl, PortDecl]> };
    }
  | {
      s: 'barrier';
      line: number;
      id: string;
      label?: string;
      columns: Array<{ input?: PortDecl; output?: PortDecl }>;
      unordered: boolean;
      order: Array<[string, string]>;
      /** The one-line form: inputs and outputs in their own orders, joined by links. */
      linked?: { inputs: PortDecl[]; outputs: PortDecl[]; links: Array<[string, string]> };
    }
  | {
      s: 'wire';
      line: number;
      chain: Endpoint[][];
      kind?: string;
      back: boolean;
      cut?: boolean | string;
      weight?: number;
    }
  | { s: 'thread'; line: number; from: Anchor; to: Anchor; label?: string; kind?: string }
  | { s: 'order'; line: number; refs: Anchor[] }
  | { s: 'below'; line: number; lower: string; upper: string };

type Anchor = Endpoint & { wire: boolean };

function parsePortList(L: Line): PortDecl[] {
  L.expect('(');
  const ps: PortDecl[] = [];
  while (!L.eat(')')) {
    if (L.done()) L.fail("expected ')'");
    L.eat(',');
    if (L.eat(')')) break;
    ps.push(parsePortDecl(L));
  }
  return ps;
}

function parsePortDecl(L: Line): PortDecl {
  const id = L.id('a port name');
  return { id, kind: L.eat(':') ? L.id('a kind') : undefined };
}

function parseEndpoint(L: Line): Endpoint {
  const free = L.eat('~');
  const text = L.str();
  if (text !== undefined) return { node: '', end: { text, pinned: !free } };
  if (free) L.fail('expected a label after ~');
  const node = L.id('a node');
  if (L.eat('.')) return { node, port: L.id('a port name') };
  return { node, label: L.str() };
}

function parseAnchor(L: Line): Anchor {
  const wire = L.is('wire') && L.peek(1)?.t === 'id' ? (L.i++, true) : false;
  return { ...parseEndpoint(L), wire };
}

/** `{ a -> x, b -> y }`: links from inputs to outputs; undefined if there is no `{`. */
function parseLinks(L: Line): Array<[string, string]> | undefined {
  if (!L.eat('{')) return undefined;
  const links: Array<[string, string]> = [];
  while (!L.eat('}')) {
    if (L.done()) L.fail("expected '}'");
    L.eat(',');
    if (L.eat('}')) break;
    const a = L.id('an input');
    L.expect('->');
    links.push([a, L.id('an output')]);
  }
  return links;
}

/**
 * Which links of a barrier can pass straight through: the largest set whose
 * inputs and outputs are in the same left-to-right order (they share
 * columns); the rest cross. Ties go to links whose kind doesn't change, so
 * values stay straight and flows turning into cases cross.
 */
function straightLinks(inputs: PortDecl[], outputs: PortDecl[], links: Array<[string, string]>): Array<[string, string]> {
  const used = (id: string) => links.filter(([a, b]) => a === id || b === id).length;
  const cand = links
    .filter(([a, b]) => used(a) === 1 && used(b) === 1)
    .map(([a, b]) => {
      const i = inputs.findIndex((p) => p.id === a), o = outputs.findIndex((p) => p.id === b);
      return { a, b, i, o, w: 1 + (inputs[i].kind === outputs[o].kind ? 0.01 : 0) };
    })
    .sort((x, y) => x.i - y.i);
  const best = cand.map((c) => c.w), prev = cand.map(() => -1);
  for (let k = 0; k < cand.length; k++)
    for (let j = 0; j < k; j++)
      if (cand[j].o < cand[k].o && best[j] + cand[k].w > best[k]) {
        best[k] = best[j] + cand[k].w;
        prev[k] = j;
      }
  let k = best.indexOf(Math.max(-Infinity, ...best));
  const out: Array<[string, string]> = [];
  for (; k >= 0; k = prev[k]) out.push([cand[k].a, cand[k].b]);
  return out.reverse();
}

/** A node declaration is `id`, `id "label"`, then optional `(ports)` and `-> (ports)`. */
function isDeclaration(L: Line): boolean {
  if (L.peek(1)?.t === 'id' && PRESETS[L.peek(1)!.v] && (!L.peek(2) || L.peek(2)!.t === 'str' || L.is('{', 2))) return true;
  let k = 1;
  if (L.peek(k)?.t === 'str') k++;
  if (L.is('(', k)) return true;
  if (L.is('->', k)) return L.is('(', k + 1);
  return !L.peek(k);
}

function parse(text: string): Stmt[] {
  const stmts: Stmt[] = [];
  const lines = text.split('\n');
  for (let n = 0; n < lines.length; n++) {
    const L = new Line(tokenize(lines[n], n + 1), n + 1);
    if (L.done()) continue;

    if (L.is('barrier') && L.peek(1)?.t === 'id') {
      L.i++;
      const id = L.id();
      const label = L.str();
      if (L.is('(')) {
        // barrier id "label" (inputs) -> (outputs) { in -> out, ... }
        const inputs = parsePortList(L);
        L.expect('->');
        const outputs = parsePortList(L);
        const links = parseLinks(L) ?? [];
        L.end();
        stmts.push({ s: 'barrier', line: n + 1, id, label, columns: [], unordered: false, order: [], linked: { inputs, outputs, links } });
        continue;
      }
      L.expect('{');
      L.end();
      const b: Extract<Stmt, { s: 'barrier' }> = { s: 'barrier', line: n + 1, id, label, columns: [], unordered: false, order: [] };
      for (n++; ; n++) {
        if (n >= lines.length) throw new DiagramError(b.line, `barrier ${id} has no closing '}'`);
        const B = new Line(tokenize(lines[n], n + 1), n + 1);
        if (B.done()) continue;
        if (B.eat('}')) {
          B.end();
          break;
        }
        if (B.eat('unordered')) b.unordered = true;
        else if (B.is('order') && !B.is('->', 1) && !B.is(':', 1)) {
          B.i++;
          const ids = [B.id('a port name')];
          while (B.eat('<')) ids.push(B.id('a port name'));
          if (ids.length < 2) B.fail("expected 'order a < b'");
          for (let i = 0; i + 1 < ids.length; i++) b.order.push([ids[i], ids[i + 1]]);
        } else {
          const input = B.is('->') ? undefined : parsePortDecl(B);
          const output = B.eat('->') && !B.done() ? parsePortDecl(B) : undefined;
          if (!input && !output) B.fail('expected a column: `in -> out`, `in ->` or `-> out`');
          b.columns.push({ input, output });
        }
        B.end();
      }
      stmts.push(b);
      continue;
    }

    if (L.is('order') && (L.peek(1)?.t === 'id') && !L.is('->', 1) && !L.is('.', 1)) {
      L.i++;
      const refs = [parseAnchor(L)];
      while (L.eat('<')) refs.push(parseAnchor(L));
      if (refs.length < 2) L.fail("expected 'order a < b'");
      L.end();
      stmts.push({ s: 'order', line: n + 1, refs });
      continue;
    }

    // `a below b`: a sits on a lower row than b, with no wire between them.
    if (L.toks.length === 3 && L.toks.every((t) => t.t === 'id') && L.is('below', 1)) {
      stmts.push({ s: 'below', line: n + 1, lower: L.toks[0].v, upper: L.toks[2].v });
      continue;
    }

    if (L.toks.some((t) => t.t === 'p' && t.v === '~~')) {
      const from = parseAnchor(L);
      L.expect('~~');
      const to = parseAnchor(L);
      const label = L.str();
      const kind = L.eat(':') ? L.id('a kind') : undefined;
      L.end();
      stmts.push({ s: 'thread', line: n + 1, from, to, label, kind });
      continue;
    }

    if (isDeclaration(L)) {
      const id = L.id();
      const label = L.str();
      const preset = L.peek()?.t === 'id' ? PRESETS[L.peek()!.v] : undefined;
      if (preset) {
        const name = L.id();
        const label = L.str();
        // { c:case -> c':case, ... }: more wires passing through beside the value
        const extra: Array<[PortDecl, PortDecl]> = [];
        if (L.eat('{')) {
          if (!preset.bracket) L.fail(`only uncollect and collect take wires passing through`);
          while (!L.eat('}')) {
            if (L.done()) L.fail("expected '}'");
            L.eat(',');
            if (L.eat('}')) break;
            const a = parsePortDecl(L);
            L.expect('->');
            extra.push([a, parsePortDecl(L)]);
          }
        }
        L.end();
        let bracket: Extract<Stmt, { s: 'node' }>['bracket'];
        if (preset.bracket === 'down')
          bracket = { open: 'down', flow: preset.outputs[0], through: [[preset.inputs[0], preset.outputs[1]], ...extra] };
        else if (preset.bracket === 'up')
          bracket = { open: 'up', flow: preset.inputs[0], through: [[preset.inputs[1], preset.outputs[0]], ...extra] };
        stmts.push({
          s: 'node', line: n + 1, id, label: label ?? name,
          inputs: [...preset.inputs, ...extra.map(([a]) => a)], outputs: [...preset.outputs, ...extra.map(([, b]) => b)],
          links: [...preset.links, ...extra.map(([a, b]) => [a.id, b.id] as [string, string])], bracket,
        });
        continue;
      }
      const inputs = L.is('(') ? parsePortList(L) : undefined;
      const outputs = L.eat('->') ? parsePortList(L) : undefined;
      const links = parseLinks(L);
      L.end();
      stmts.push({ s: 'node', line: n + 1, id, label, inputs, outputs, links });
      continue;
    }

    // A wire chain: group -> group -> ..., then options.
    const chain: Endpoint[][] = [];
    do {
      const group = [parseEndpoint(L)];
      while (L.eat(',')) group.push(parseEndpoint(L));
      chain.push(group);
    } while (L.eat('->'));
    if (chain.length < 2) L.fail("expected '->'");
    const w: Extract<Stmt, { s: 'wire' }> = { s: 'wire', line: n + 1, chain, back: false };
    while (!L.done()) {
      if (L.eat(':')) w.kind = L.id('a kind');
      else if (L.eat('back')) w.back = true;
      else if (L.eat('nocut')) w.cut = false;
      else if (L.eat('cut')) w.cut = L.str() ?? true;
      else if (L.eat('weight')) {
        const v = Number(L.id('a number'));
        if (!(v > 0)) L.fail('weight must be a positive number');
        w.weight = v;
      } else L.fail(`unknown wire option '${L.peek()!.v}' (options: :kind, back, cut, cut "label", nocut, weight N)`);
    }
    stmts.push(w);
  }
  return stmts;
}

// ---------------------------------------------------------------------------
// Building the graph
// ---------------------------------------------------------------------------

interface NodeBuild {
  id: string;
  line: number;
  label: string;
  /** Where the label was given, if it was. */
  labelLine?: number;
  isBarrier: boolean;
  symbol?: { links: Array<[string, string]> };
  bracket?: { open: 'down' | 'up'; flow: string; through: Array<[string, string]> };
  inputs: PortDecl[];
  outputs: PortDecl[];
  barrier?: Extract<Stmt, { s: 'barrier' }>;
  wireLabel?: { text: string; end: 'source' | 'sink'; pin?: 'top' | 'bottom' };
}

export interface ParsedDiagram {
  graph: Graph<string>;
}

/**
 * Gives every flow and every case its own colour. A wire is one identity end
 * to end, and so is a link through a node (a commute keeps its two flows
 * apart; a diagonal or a collect's pass-through keeps a wire's colour);
 * links into one output share it, which is how a join's two flows become one;
 * a link that turns a flow into a case (a race) keeps its colour too.
 * Anything else is a new identity: each uncollect's flow, each case of a
 * split. Identities take colour tags c1..c8 in order of first appearance
 * (c-other past eight), added to the port's kind ("flow" -> "flow c2").
 */
function colourIdentities(nodes: Map<string, NodeBuild>, edges: Edge[]) {
  const base = (k?: string) => (k === 'flow' || k === 'case' ? k : undefined);
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    const p = parent.get(x) ?? x;
    if (p === x) return x;
    const r = find(p);
    parent.set(x, r);
    return r;
  };
  const kindOf = (node: string, port: string) => {
    const nb = nodes.get(node)!;
    return base([...nb.inputs, ...nb.outputs].find((q) => q.id === port)?.kind);
  };
  // A link may change a wire's kind and keep its identity (a race's flow becoming its case).
  const union = (n1: string, p1: string, n2: string, p2: string) => {
    if (!kindOf(n1, p1) || !kindOf(n2, p2)) return;
    parent.set(find(`${n1}.${p1}`), find(`${n2}.${p2}`));
  };
  for (const e of edges) union(e.from.node, e.from.port, e.to.node, e.to.port);
  for (const nb of nodes.values()) {
    const links: Array<[string, string]> = nb.symbol?.links ?? nb.bracket?.through ?? nb.barrier?.linked?.links ??
      (nb.barrier?.columns ?? []).flatMap((c) => (c.input && c.output ? [[c.input.id, c.output.id] as [string, string]] : []));
    for (const [a, b] of links) union(nb.id, a, nb.id, b);
  }
  const slot = new Map<string, string>();
  for (const nb of [...nodes.values()].sort((a, b) => a.line - b.line))
    for (const p of [...nb.inputs, ...nb.outputs]) {
      if (!base(p.kind)) continue;
      const r = find(`${nb.id}.${p.id}`);
      if (!slot.has(r)) slot.set(r, slot.size < 8 ? `c${slot.size + 1}` : 'c-other');
    }
  for (const nb of nodes.values())
    for (const p of [...nb.inputs, ...nb.outputs]) if (base(p.kind)) p.kind = `${p.kind} ${slot.get(find(`${nb.id}.${p.id}`))}`;
}

/**
 * A case and the values it governs sit together: on each side of a barrier,
 * every case port is grouped with the run of value ports just left of it.
 */
function caseGroups(nb: NodeBuild): string[][] {
  const base = (k?: string) => k?.split(' ')[0];
  const groups: string[][] = [];
  for (const side of [nb.inputs, nb.outputs])
    side.forEach((p, i) => {
      if (base(p.kind) !== 'case') return;
      let j = i;
      while (j > 0 && base(side[j - 1].kind) === undefined) j--;
      if (j < i) groups.push(side.slice(j, i + 1).map((q) => q.id));
    });
  return groups;
}

/** Parses diagram text into a graph rendered with text nodes and barriers. Throws DiagramError. */
export function parseDiagram(text: string): ParsedDiagram {
  const stmts = parse(text);
  const nodes = new Map<string, NodeBuild>();

  // Declarations first, so they may come after a wire that uses the node.
  for (const st of stmts) {
    if (st.s !== 'node' && st.s !== 'barrier') continue;
    if (nodes.has(st.id)) throw new DiagramError(st.line, `${st.id} is declared twice (first on line ${nodes.get(st.id)!.line})`);
    if (st.s === 'node') {
      nodes.set(st.id, {
        id: st.id, line: st.line, label: st.label ?? (st.links ? '' : st.id), labelLine: st.label !== undefined ? st.line : undefined, isBarrier: false,
        inputs: (st.inputs ?? []).map((p) => ({ ...p })), outputs: (st.outputs ?? []).map((p) => ({ ...p })),
        symbol: st.links && !st.bracket ? { links: st.links } : undefined,
        bracket: st.bracket && { open: st.bracket.open, flow: st.bracket.flow.id, through: st.bracket.through.map(([a, b]) => [a.id, b.id]) },
      });
      for (const [a, b] of st.links ?? []) {
        if (!(st.inputs ?? []).some((p) => p.id === a)) throw new DiagramError(st.line, `${st.id} has no input ${a} to link from`);
        if (!(st.outputs ?? []).some((p) => p.id === b)) throw new DiagramError(st.line, `${st.id} has no output ${b} to link to`);
      }
    } else if (st.linked) {
      const { inputs, outputs, links } = st.linked;
      for (const [a, b] of links) {
        if (!inputs.some((p) => p.id === a)) throw new DiagramError(st.line, `barrier ${st.id} has no input ${a} to link from`);
        if (!outputs.some((p) => p.id === b)) throw new DiagramError(st.line, `barrier ${st.id} has no output ${b} to link to`);
      }
      nodes.set(st.id, { id: st.id, line: st.line, label: st.label ?? '', isBarrier: true, inputs: [...inputs], outputs: [...outputs], barrier: st });
    } else {
      const inputs = st.columns.flatMap((c) => (c.input ? [c.input] : []));
      const outputs = st.columns.flatMap((c) => (c.output ? [c.output] : []));
      nodes.set(st.id, { id: st.id, line: st.line, label: st.label ?? '', isBarrier: true, inputs, outputs, barrier: st });
    }
    const nb = nodes.get(st.id)!;
    const seen = new Set<string>();
    for (const p of [...nb.inputs, ...nb.outputs]) {
      if (seen.has(p.id)) throw new DiagramError(st.line, `${st.id} has two ports named ${p.id}`);
      seen.add(p.id);
    }
  }

  const node = (id: string, line: number): NodeBuild => {
    if (!nodes.has(id)) nodes.set(id, { id, line, label: id, isBarrier: false, inputs: [], outputs: [] });
    return nodes.get(id)!;
  };
  const hasPort = (nb: NodeBuild, p: string) => nb.inputs.some((q) => q.id === p) || nb.outputs.some((q) => q.id === p);
  const fresh = (nb: NodeBuild, base: string) => {
    for (let i = 1; ; i++) {
      const id = i === 1 ? base : `${base}${i}`;
      if (!hasPort(nb, id)) return id;
    }
  };
  /** Barriers and symbols have exactly the ports they declare: wires can't add more. */
  const closed = (nb: NodeBuild) => (nb.isBarrier ? 'barrier' : nb.symbol || nb.bracket ? 'symbol' : undefined);
  const connected = new Set<string>(); // inputs with a wire
  const key = (n: string, p: string) => `${n}.${p}`;

  /** The output port an endpoint means as a source. */
  const sourcePort = (e: Endpoint, line: number, inChainMiddle: boolean): PortDecl => {
    const nb = node(e.node, line);
    if (e.port !== undefined) {
      const out = nb.outputs.find((q) => q.id === e.port);
      if (out) return out;
      if (inChainMiddle && nb.inputs.some((q) => q.id === e.port)) return sourcePort({ node: e.node }, line, false);
      if (nb.inputs.some((q) => q.id === e.port)) throw new DiagramError(line, `${e.node}.${e.port} is an input; a wire can't start there`);
      if (closed(nb)) throw new DiagramError(line, `${closed(nb)} ${e.node} has no output ${e.port}`);
      const p = { id: e.port };
      nb.outputs.push(p);
      return p;
    }
    if (nb.outputs.length === 1) return nb.outputs[0];
    if (nb.outputs.length > 1) throw new DiagramError(line, `${e.node} has several outputs; say which one (${e.node}.${nb.outputs[0].id})`);
    if (closed(nb)) throw new DiagramError(line, `${closed(nb)} ${e.node} has no outputs`);
    const p = { id: fresh(nb, 'out') };
    nb.outputs.push(p);
    return p;
  };

  /** The input port an endpoint means as a sink. */
  const sinkPort = (e: Endpoint, line: number): PortDecl => {
    const nb = node(e.node, line);
    if (e.port !== undefined) {
      const inp = nb.inputs.find((q) => q.id === e.port);
      if (inp) return inp;
      if (nb.outputs.some((q) => q.id === e.port)) throw new DiagramError(line, `${e.node}.${e.port} is an output; a wire can't end there`);
      if (closed(nb)) throw new DiagramError(line, `${closed(nb)} ${e.node} has no input ${e.port}`);
      const p = { id: e.port };
      nb.inputs.push(p);
      return p;
    }
    const free = nb.inputs.find((q) => !connected.has(key(nb.id, q.id)));
    if (free) return free;
    if (closed(nb)) throw new DiagramError(line, `${closed(nb)} ${e.node} has no free input left; name one`);
    const p = { id: fresh(nb, 'in') };
    nb.inputs.push(p);
    return p;
  };

  // Wire-end labels become label nodes of their own, one per mention.
  let labels = 0;
  for (const st of stmts) {
    if (st.s !== 'wire') continue;
    st.chain.forEach((group, i) => {
      for (const e of group) {
        if (!e.end) continue;
        const end = i === 0 ? 'source' : i === st.chain.length - 1 ? 'sink' : undefined;
        if (!end) throw new DiagramError(st.line, `a label can only start or end a wire ("${e.end.text}")`);
        e.node = `label${++labels}`;
        const port = { id: end === 'source' ? 'out' : 'in' };
        nodes.set(e.node, {
          id: e.node, line: st.line, label: e.end.text, isBarrier: false,
          inputs: end === 'sink' ? [port] : [], outputs: end === 'source' ? [port] : [],
          wireLabel: { text: e.end.text, end, pin: e.end.pinned ? (end === 'source' ? 'top' : 'bottom') : undefined },
        });
      }
    });
  }

  const edges: Edge[] = [];
  for (const st of stmts) {
    if (st.s !== 'wire') continue;
    for (const e of st.chain.flat()) {
      if (e.label === undefined) continue;
      const nb = node(e.node, st.line);
      if (closed(nb)) throw new DiagramError(st.line, `label ${closed(nb)} ${e.node} in its declaration`);
      if (nb.labelLine !== undefined && nb.label !== e.label)
        throw new DiagramError(st.line, `${e.node} already has the label "${nb.label}" (line ${nb.labelLine})`);
      nb.label = e.label;
      nb.labelLine = st.line;
    }
    for (let i = 0; i + 1 < st.chain.length; i++) {
      for (const a of st.chain[i]) {
        const from = sourcePort(a, st.line, i > 0);
        if (st.kind && !from.kind) from.kind = st.kind;
        for (const b of st.chain[i + 1]) {
          const to = sinkPort(b, st.line);
          const k = key(b.node, to.id);
          if (connected.has(k)) throw new DiagramError(st.line, `${k} already has a wire into it`);
          connected.add(k);
          if (st.kind && !to.kind) to.kind = st.kind;
          const e: Edge = { from: { node: a.node, port: from.id }, to: { node: b.node, port: to.id } };
          if (st.back) e.back = true;
          if (st.cut !== undefined) e.cut = st.cut;
          if (st.weight !== undefined) e.weight = st.weight;
          if (a.end || b.end) e.cut = false; // a label already marks a loose end
          edges.push(e);
        }
      }
    }
  }

  // A label starting a wire has no kind of its own: it takes the kind of the port it feeds.
  for (const e of edges) {
    const src = nodes.get(e.from.node)!;
    if (!src.wireLabel || src.outputs[0].kind) continue;
    src.outputs[0].kind = nodes.get(e.to.node)!.inputs.find((q) => q.id === e.to.port)!.kind;
  }

  /** Resolves a thread or order anchor that names a port (or a node with one obvious port). */
  const anchorPort = (a: Anchor, line: number, what: string): PortRef => {
    const nb = nodes.get(a.node);
    if (!nb) throw new DiagramError(line, `no node ${a.node}`);
    if (a.port !== undefined) {
      if (a.wire ? !nb.outputs.some((q) => q.id === a.port) : !hasPort(nb, a.port))
        throw new DiagramError(line, `${a.node} has no ${a.wire ? 'output' : 'port'} ${a.port}`);
      return { node: a.node, port: a.port };
    }
    const cands = a.wire ? nb.outputs : nb.outputs.length ? nb.outputs : nb.inputs;
    if (cands.length !== 1) throw new DiagramError(line, `say which port of ${a.node} the ${what} attaches to (${a.node}.port)`);
    return { node: a.node, port: cands[0].id };
  };

  const threads: Thread[] = [];
  const constraints: OrderConstraint[] = [];
  for (const st of stmts) {
    if (st.s === 'thread') {
      const anchor = (a: Anchor): ThreadAnchor => (a.wire ? { wire: anchorPort(a, st.line, 'thread') } : { port: anchorPort(a, st.line, 'thread') });
      threads.push({ id: `t${threads.length + 1}`, from: anchor(st.from), to: anchor(st.to), label: st.label, kind: st.kind });
    } else if (st.s === 'order') {
      const ref = (a: Anchor): OrderRef => {
        if (a.wire) return { wire: anchorPort(a, st.line, 'order') };
        if (a.port !== undefined) throw new DiagramError(st.line, `order takes nodes or 'wire ${a.node}.${a.port}'`);
        if (!nodes.has(a.node)) throw new DiagramError(st.line, `no node ${a.node}`);
        return { node: a.node };
      };
      for (let i = 0; i + 1 < st.refs.length; i++) constraints.push({ left: ref(st.refs[i]), right: ref(st.refs[i + 1]) });
    }
  }

  const below: Array<[string, string]> = [];
  for (const st of stmts) {
    if (st.s !== 'below') continue;
    for (const id of [st.lower, st.upper]) if (!nodes.has(id)) throw new DiagramError(st.line, `no node ${id}`);
    below.push([st.upper, st.lower]);
  }

  colourIdentities(nodes, edges);
  // A thread marked :flow or :case takes the colour of the flow or case it is anchored to (its start, else its end).
  for (const t of threads) {
    if (t.kind !== 'flow' && t.kind !== 'case') continue;
    for (const anchor of [t.from, t.to]) {
      const ref = 'wire' in anchor ? anchor.wire : anchor.port;
      const nb = nodes.get(ref.node)!;
      const kind = [...nb.inputs, ...nb.outputs].find((q) => q.id === ref.port)?.kind;
      if (kind?.split(' ')[0] === t.kind) {
        t.kind = kind;
        break;
      }
    }
  }

  const graphNodes: GraphNode<string>[] = [...nodes.values()]
    .sort((a, b) => a.line - b.line)
    .map((nb) => {
      if (nb.wireLabel) {
        const w = nb.wireLabel;
        return wireLabel(nb.id, w.text, w.end, { kind: (w.end === 'source' ? nb.outputs : nb.inputs)[0].kind, pin: w.pin });
      }
      const port = (id: string) => [...nb.inputs, ...nb.outputs].find((p) => p.id === id)!;
      if (nb.bracket) {
        const k = nb.bracket;
        return bracketNode(nb.id, { open: k.open, flow: port(k.flow), through: k.through.map(([a, b]) => [port(a), port(b)]), label: nb.label || undefined });
      }
      if (nb.symbol) return symbolNode(nb.id, { inputs: nb.inputs, outputs: nb.outputs, links: nb.symbol.links, label: nb.label || undefined });
      if (!nb.barrier) return textNode(nb.id, nb.label, { inputs: nb.inputs, outputs: nb.outputs });
      const b = nb.barrier;
      if (b.linked) {
        const straight = straightLinks(nb.inputs, nb.outputs, b.linked.links);
        // One wire carrying all the others across: draw it as that wire, on a diagonal.
        const links = b.linked.links, ni = nb.inputs.length, no = nb.outputs.length;
        const bent = links.filter(([x, y]) => !straight.some(([p, q]) => p === x && q === y));
        if (ni === no && links.length === ni && straight.length === ni - 1 && bent.length === 1 && ni >= 2) {
          const [a, o] = bent[0];
          const ia = nb.inputs.findIndex((p) => p.id === a), io = nb.outputs.findIndex((p) => p.id === o);
          const dir = ia === 0 && io === no - 1 ? 'right' : ia === ni - 1 && io === 0 ? 'left' : undefined;
          if (dir)
            return diagonalNode(nb.id, {
              carrier: [port(a), port(o)],
              through: straight.map(([x, y]) => [port(x), port(y)]),
              direction: dir,
              label: b.label,
            });
        }
        const col = new Map<string, string>();
        straight.forEach(([a, o], k) => {
          col.set(a, `s${k}`);
          col.set(o, `s${k}`);
        });
        return barrier(nb.id, {
          label: b.label,
          inputs: nb.inputs.map((p) => ({ ...p, column: col.get(p.id) })),
          outputs: nb.outputs.map((p) => ({ ...p, column: col.get(p.id) })),
          links: b.linked.links,
          groups: caseGroups(nb),
        });
      }
      const cols = b.columns.map((c, i) => `c${i}`);
      for (const [l, r] of b.order)
        for (const p of [l, r]) if (!hasPort(nb, p)) throw new DiagramError(b.line, `barrier ${b.id} has no port ${p}`);
      return barrier(nb.id, {
        label: b.label,
        inputs: b.columns.flatMap((c, i) => (c.input ? [{ ...c.input, column: cols[i] }] : [])),
        outputs: b.columns.flatMap((c, i) => (c.output ? [{ ...c.output, column: cols[i] }] : [])),
        orderedPorts: !b.unordered,
        order: b.order,
        groups: b.unordered ? undefined : caseGroups(nb),
      });
    });

  return { graph: { nodes: graphNodes, edges, constraints, threads, below } };
}
