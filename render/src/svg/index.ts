// SVG implementation of the generic rendering interface, with R = string
// (works the same in the browser and in Node). Elements carry ids and
// data attributes so they can be picked out for clicking and animation.
//
// Node builders: textNode (a labelled box) and barrier (a stretchy bar).
// Others can be added freely -- a node is anything with a size, ports,
// and a render function.

import type { CutStubInfo, ElasticNode, FixedNode, PlacedNode, PlacedThread, PlacedWire, Point, Renderer } from '../model.js';

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const n = (v: number) => (Math.round(v * 10) / 10).toString();
/** A kind is one or more space-separated style tags ("flow", "flow c2"): each becomes a kind-<tag> class. */
const cls = (kind?: string) => (kind ? kind.trim().split(/\s+/).map((t) => ` kind-${esc(t)}`).join('') : '');
const isFlow = (kind?: string) => !!kind && kind.split(/\s+/).includes('flow');

// ---------------------------------------------------------------------------
// Port shorthand: "name", "name:kind", "name:kind@column", "name@column"
// ---------------------------------------------------------------------------

export type PortSpec = string | { id: string; kind?: string; column?: string };

export function parsePort(p: PortSpec): { id: string; kind?: string; column?: string } {
  if (typeof p !== 'string') return p;
  const m = /^([^:@]+)(?::([^@]+))?(?:@(.+))?$/.exec(p);
  if (!m) throw new Error(`bad port spec ${p}`);
  return { id: m[1], kind: m[2], column: m[3] };
}

// ---------------------------------------------------------------------------
// Text node
// ---------------------------------------------------------------------------

export const CHAR_W = 7.8; // 13px monospace
const PORT_SPACING = 18;

export interface TextNodeOptions {
  inputs?: PortSpec[];
  outputs?: PortSpec[];
  /** Extra CSS class for styling (e.g. "source", "sink", "io"). */
  className?: string;
}

export function textNode(id: string, label: string, opts: TextNodeOptions = {}): FixedNode<string> {
  const ins = (opts.inputs ?? []).map(parsePort);
  const outs = (opts.outputs ?? []).map(parsePort);
  const width = Math.max(40, label.length * CHAR_W + 24, Math.max(ins.length, outs.length) * PORT_SPACING + 8);
  const height = 28;
  const spread = (k: number, i: number) => (width * (i + 0.5)) / k;
  return {
    type: 'fixed',
    id,
    width,
    height,
    inputs: ins.map((p, i) => ({ id: p.id, kind: p.kind, x: spread(ins.length, i) })),
    outputs: outs.map((p, i) => ({ id: p.id, kind: p.kind, x: spread(outs.length, i) })),
    render: (pl: PlacedNode) =>
      `<g class="node text-node${opts.className ? ' ' + esc(opts.className) : ''}" data-node="${esc(id)}">` +
      `<rect class="node-box" x="${n(pl.x)}" y="${n(pl.y)}" width="${n(pl.width)}" height="${n(pl.height)}" rx="5"/>` +
      `<text class="node-label" x="${n(pl.x + pl.width / 2)}" y="${n(pl.y + pl.height / 2)}">${esc(label)}</text>` +
      portDots(pl) +
      `</g>`,
  };
}

function portDots(pl: PlacedNode) {
  return [...pl.inputs, ...pl.outputs]
    .map((p) => `<circle class="port${cls(p.kind)}" data-port="${esc(p.id)}" cx="${n(p.x)}" cy="${n(p.y)}" r="2.5"/>`)
    .join('');
}

// ---------------------------------------------------------------------------
// Symbol node
// ---------------------------------------------------------------------------

export interface SymbolNodeOptions {
  inputs: PortSpec[];
  outputs: PortSpec[];
  /**
   * How wires move through the node: [input, output] pairs. Two links into
   * one output merge (join); two out of one input split (uncollect); links
   * whose order differs top to bottom cross (commute).
   */
  links: Array<[string, string]>;
  /** Shown in italics beside the symbol, for readers who don't know it. */
  label?: string;
  className?: string;
}

const SYMBOL_PORT_SPACING = 20;

/**
 * One wire through a node, from (x1, y1) down to (x2, y2): the S-curve
 * (x1,y1) (x1,ym) (x2,ym) (x2,y2), split at its middle so the top half can
 * take the input's kind and the bottom half the output's.
 */
function linkHalves(x1: number, y1: number, x2: number, y2: number, kin?: string, kout?: string) {
  const ym = (y1 + y2) / 2, xm = (x1 + x2) / 2;
  const q1 = (y1 + ym) / 2, q3 = (ym + y2) / 2;
  return [
    { kind: kin, d: `M${n(x1)},${n(y1)} C${n(x1)},${n(q1)} ${n((x1 + xm) / 2)},${n(ym)} ${n(xm)},${n(ym)}` },
    { kind: kout, d: `M${n(xm)},${n(ym)} C${n((xm + x2) / 2)},${n(ym)} ${n(x2)},${n(q3)} ${n(x2)},${n(y2)}` },
  ];
}

/** Link halves as wire-styled paths, thin under thick. */
function drawHalves(halves: Array<{ kind?: string; d: string }>) {
  return halves
    .sort((p, q) => (isFlow(p.kind) ? 1 : 0) - (isFlow(q.kind) ? 1 : 0))
    .map((h) => `<g class="wire${cls(h.kind)}"><path d="${h.d}"/></g>`)
    .join('');
}

/**
 * A node drawn as the wires inside it rather than as a box. Each link is an
 * S-curve from its input to its output; its top half takes the input's
 * kind (colour) and its bottom half the output's, so a value can be seen
 * turning into a flow (uncollect) or a flow ending in a value (collect).
 */
export function symbolNode(id: string, opts: SymbolNodeOptions): FixedNode<string> {
  const ins = opts.inputs.map(parsePort);
  const outs = opts.outputs.map(parsePort);
  const symW = Math.max(28, Math.max(ins.length, outs.length) * SYMBOL_PORT_SPACING + 8);
  const labelW = opts.label ? opts.label.length * 6.6 + 8 : 0;
  const height = 34;
  const spread = (k: number, i: number) => (symW * (i + 0.5)) / k;
  for (const [a, b] of opts.links) {
    if (!ins.some((p) => p.id === a)) throw new Error(`symbol ${id}: link from unknown input ${a}`);
    if (!outs.some((p) => p.id === b)) throw new Error(`symbol ${id}: link to unknown output ${b}`);
  }
  return {
    type: 'fixed',
    id,
    width: symW + labelW,
    height,
    inputs: ins.map((p, i) => ({ id: p.id, kind: p.kind, x: spread(ins.length, i) })),
    outputs: outs.map((p, i) => ({ id: p.id, kind: p.kind, x: spread(outs.length, i) })),
    render: (pl: PlacedNode) => {
      const yT = pl.y, yB = pl.y + pl.height, yM = (yT + yB) / 2;
      const halves = opts.links.flatMap(([a, b]) => {
        const pi = pl.inputs.find((q) => q.id === a)!, po = pl.outputs.find((q) => q.id === b)!;
        return linkHalves(pi.x, yT, po.x, yB, pi.kind, po.kind);
      });
      return (
        `<g class="node symbol${opts.className ? ' ' + esc(opts.className) : ''}" data-node="${esc(id)}">` +
        `<rect class="symbol-bg" x="${n(pl.x - 3)}" y="${n(yT)}" width="${n(symW + 6)}" height="${n(pl.height)}" rx="6"/>` +
        drawHalves(halves) +
        (opts.label ? `<text class="symbol-label" x="${n(pl.x + symW + 6)}" y="${n(yM)}">${esc(opts.label)}</text>` : '') +
        portDots(pl) +
        `</g>`
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Bracket (uncollect / collect)
// ---------------------------------------------------------------------------

export interface BracketOptions {
  /** `down`: ⊓, opening onto what's below (uncollect); `up`: ⊔, closing what's above (collect). */
  open: 'down' | 'up';
  /** The flow, attached at the bracket's left leg: an output if `down`, an input if `up`. */
  flow: PortSpec;
  /** Wires passing straight down through the bracket, left to right; the first is the main value. */
  through: Array<[PortSpec, PortSpec]>;
  label?: string;
}

const BRACKET_SPACING = 14;

/**
 * A small square bracket in the flow's colour. An uncollect (`down`) opens
 * a flow: the value passes down through the middle and the flow leaves from
 * the left leg. A collect (`up`) closes one: the flow arrives at the left
 * leg and the value (and any case beside it) passes through.
 */
export function bracketNode(id: string, opts: BracketOptions): FixedNode<string> {
  const flow = parsePort(opts.flow);
  const through = opts.through.map(([a, b]) => [parsePort(a), parsePort(b)] as const);
  const xs = through.map((_, i) => 4 + BRACKET_SPACING * (i + 1));
  const symW = xs[xs.length - 1] + BRACKET_SPACING + 4; // the last wire passes as far from the right tick as the value from the left leg
  const labelW = opts.label ? opts.label.length * 6.6 + 8 : 0;
  const height = 22;
  const flowPort = { id: flow.id, kind: flow.kind, x: 4 };
  return {
    type: 'fixed',
    id,
    width: symW + labelW,
    height,
    inputs: [...(opts.open === 'up' ? [flowPort] : []), ...through.map(([a], i) => ({ id: a.id, kind: a.kind, x: xs[i] }))],
    outputs: [...(opts.open === 'down' ? [flowPort] : []), ...through.map(([, b], i) => ({ id: b.id, kind: b.kind, x: xs[i] }))],
    render: (pl: PlacedNode) => {
      const x0 = pl.x + 4, x1 = pl.x + symW - 4, yT = pl.y, yB = pl.y + pl.height;
      const yBar = opts.open === 'down' ? yT + 7 : yB - 7;
      const tick = opts.open === 'down' ? 6 : -6;
      // left leg runs on as the flow wire; the right leg is a short tick
      const legEnd = opts.open === 'down' ? yB : yT;
      const bracket = `M${n(x0)},${n(legEnd)} L${n(x0)},${n(yBar)} L${n(x1)},${n(yBar)} L${n(x1)},${n(yBar + tick)}`;
      const throughs = through
        .map(([a, b], i) => {
          const x = pl.x + xs[i];
          return drawHalves([
            { kind: a.kind, d: `M${n(x)},${n(yT)} L${n(x)},${n((yT + yB) / 2)}` },
            { kind: b.kind, d: `M${n(x)},${n((yT + yB) / 2)} L${n(x)},${n(yB)}` },
          ]);
        })
        .join('');
      return (
        `<g class="node bracket" data-node="${esc(id)}">` +
        `<g class="wire${cls(flow.kind)} bracket-shape"><path d="${bracket}"/></g>` +
        throughs +
        (opts.label ? `<text class="symbol-label" x="${n(pl.x + symW + 4)}" y="${n((yT + yB) / 2)}">${esc(opts.label)}</text>` : '') +
        `</g>`
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Diagonal (one wire carrying others across)
// ---------------------------------------------------------------------------

export interface DiagonalOptions {
  /** The carried wires, left to right, each passing straight down: [input, output]. */
  through: Array<[PortSpec, PortSpec]>;
  /** The carrying wire: [input, output]. It enters on one side and leaves on the other. */
  carrier: [PortSpec, PortSpec];
  /** `right`: enters left of the carried wires and leaves right of them; `left`: the reverse. */
  direction: 'right' | 'left';
  label?: string;
}

const DIAGONAL_SPACING = 18;
const DIAGONAL_MARGIN = 6;

/**
 * A wire that turns into a 45° segment and carries other wires across: they
 * pass straight down through it, each marked where it crosses. This is how
 * a flow lets a value and its case cross over it (a stop-at), drawn as the
 * flow itself rather than as a bar.
 */
export function diagonalNode(id: string, opts: DiagonalOptions): FixedNode<string> {
  const through = opts.through.map(([a, b]) => [parsePort(a), parsePort(b)] as const);
  const [cin, cout] = opts.carrier.map(parsePort);
  const k = through.length, span = (k + 1) * DIAGONAL_SPACING;
  const pad = 4;
  const symW = span + 2 * pad;
  const labelW = opts.label ? opts.label.length * 6.6 + 8 : 0;
  const height = span + 2 * DIAGONAL_MARGIN;
  const right = opts.direction === 'right';
  const xIn = right ? pad : pad + span, xOut = right ? pad + span : pad;
  const xThrough = through.map((_, i) => pad + DIAGONAL_SPACING * (i + 1));
  return {
    type: 'fixed',
    id,
    width: symW + labelW,
    height,
    inputs: right
      ? [{ id: cin.id, kind: cin.kind, x: xIn }, ...through.map(([a], i) => ({ id: a.id, kind: a.kind, x: xThrough[i] }))]
      : [...through.map(([a], i) => ({ id: a.id, kind: a.kind, x: xThrough[i] })), { id: cin.id, kind: cin.kind, x: xIn }],
    outputs: right
      ? [...through.map(([, b], i) => ({ id: b.id, kind: b.kind, x: xThrough[i] })), { id: cout.id, kind: cout.kind, x: xOut }]
      : [{ id: cout.id, kind: cout.kind, x: xOut }, ...through.map(([, b], i) => ({ id: b.id, kind: b.kind, x: xThrough[i] }))],
    render: (pl: PlacedNode) => {
      const yT = pl.y, yB = pl.y + pl.height, y1 = yT + DIAGONAL_MARGIN, y2 = yB - DIAGONAL_MARGIN;
      const ax = pl.x + xIn, bx = pl.x + xOut;
      const yAt = (x: number) => y1 + Math.abs(x - ax); // where the diagonal is at x
      const carrier = drawHalves([
        { kind: cin.kind, d: `M${n(ax)},${n(yT)} L${n(ax)},${n(y1)} L${n((ax + bx) / 2)},${n((y1 + y2) / 2)}` },
        { kind: cout.kind, d: `M${n((ax + bx) / 2)},${n((y1 + y2) / 2)} L${n(bx)},${n(y2)} L${n(bx)},${n(yB)}` },
      ]);
      const carried = through
        .map(([a, b], i) => {
          const x = pl.x + xThrough[i], yc = yAt(x);
          return drawHalves([
            { kind: a.kind, d: `M${n(x)},${n(yT)} L${n(x)},${n(yc)}` },
            { kind: b.kind, d: `M${n(x)},${n(yc)} L${n(x)},${n(yB)}` },
          ]);
        })
        .join('');
      const marks = through
        .map((_, i) => {
          const x = pl.x + xThrough[i];
          return `<circle class="pass-through${cls(cin.kind)}" cx="${n(x)}" cy="${n(yAt(x))}" r="3.2"/>`;
        })
        .join('');
      return (
        `<g class="node diagonal" data-node="${esc(id)}">` +
        carried +
        carrier +
        marks +
        (opts.label ? `<text class="symbol-label" x="${n(pl.x + symW + 4)}" y="${n((yT + yB) / 2)}">${esc(opts.label)}</text>` : '') +
        `</g>`
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Wire-end label
// ---------------------------------------------------------------------------

export interface WireLabelOptions {
  /** Kind of the label's one port (colours nothing itself; the wire's source port does). */
  kind?: string;
  /** Pin to the top or bottom edge of the diagram. */
  pin?: 'top' | 'bottom';
}

/**
 * Not an operation: just text marking a loose end of a wire. A `source`
 * label is where a wire comes in from elsewhere (one output, at the bottom
 * of the text); a `sink` label is where it goes on elsewhere (one input, on top).
 */
export function wireLabel(id: string, text: string, end: 'source' | 'sink', opts: WireLabelOptions = {}): FixedNode<string> {
  const width = Math.max(12, text.length * CHAR_W + 4);
  const port = [{ id: end === 'source' ? 'out' : 'in', kind: opts.kind, x: width / 2 }];
  return {
    type: 'fixed',
    id,
    width,
    height: 18,
    spacing: 14, // just text: closer than boxes, but a clear word gap apart
    inputs: end === 'sink' ? port : [],
    outputs: end === 'source' ? port : [],
    pin: opts.pin,
    render: (pl: PlacedNode) =>
      `<g class="node wire-label ${end}" data-node="${esc(id)}">` +
      `<text class="wire-label-text" x="${n(pl.x + pl.width / 2)}" y="${n(pl.y + pl.height / 2)}">${esc(text)}</text>` +
      `</g>`,
  };
}

// ---------------------------------------------------------------------------
// Barrier
// ---------------------------------------------------------------------------

export interface BarrierOptions {
  inputs: PortSpec[];
  outputs: PortSpec[];
  orderedPorts?: boolean;
  order?: Array<[string, string]>;
  /**
   * [input, output] pairs that are the same wire. Pairs sharing a column
   * (`name@column`) pass straight through; if any pair does not, the
   * barrier becomes two bars with the wires crossing between them.
   */
  links?: Array<[string, string]>;
  /** Ports that sit together at a tight spacing (see ElasticNode.groups). */
  groups?: string[][];
  label?: string;
  className?: string;
}

const BAR = 6;
const CROSSING_HEIGHT = 34;

export function barrier(id: string, opts: BarrierOptions): ElasticNode<string> {
  const inputs = opts.inputs.map(parsePort), outputs = opts.outputs.map(parsePort);
  const colOf = new Map([...inputs, ...outputs].map((p) => [p.id, p.column ?? `own:${p.id}`]));
  const links = opts.links ?? [];
  const crossing = links.some(([a, b]) => colOf.get(a) !== colOf.get(b));
  // Every wire through: the declared links, plus columns holding an input and an output.
  const through = [...links];
  for (const i of inputs)
    for (const o of outputs)
      if (i.column && i.column === o.column && !through.some(([a, b]) => a === i.id && b === o.id)) through.push([i.id, o.id]);
  const height = crossing ? CROSSING_HEIGHT : BAR;
  // The label sits beside the bar's right end, inside the barrier's own box
  // (reserved as right padding), so the layout keeps wires away from it.
  const labelW = opts.label ? opts.label.length * 6.6 + 6 : 0;
  return {
    type: 'elastic',
    id,
    height,
    padding: { left: 10, right: 10 + labelW },
    inputs,
    outputs,
    orderedPorts: opts.orderedPorts,
    order: opts.order,
    links,
    groups: opts.groups,
    render: (pl: PlacedNode) => {
      const w = pl.width - labelW, yT = pl.y, yB = pl.y + pl.height;
      const bar = (y: number) => `<rect class="barrier-bar" x="${n(pl.x)}" y="${n(y)}" width="${n(w)}" height="${BAR}" rx="3"/>`;
      const inner = crossing
        ? drawHalves(
            through.flatMap(([a, b]) => {
              const pi = pl.inputs.find((q) => q.id === a)!, po = pl.outputs.find((q) => q.id === b)!;
              return linkHalves(pi.x, yT + BAR, po.x, yB - BAR, pi.kind, po.kind);
            }),
          ) + bar(yT) + bar(yB - BAR)
        : bar(yT);
      return (
        `<g class="node barrier${crossing ? ' crossing' : ''}${opts.className ? ' ' + esc(opts.className) : ''}" data-node="${esc(id)}">` +
        inner +
        (opts.label ? `<text class="barrier-label" x="${n(pl.x + pl.width)}" y="${n((yT + yB) / 2)}">${esc(opts.label)}</text>` : '') +
        portDots(pl) +
        `</g>`
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Wires and threads
// ---------------------------------------------------------------------------

/** Polyline with rounded corners. */
export function roundedPath(ps: Point[], radius = 7): string {
  if (ps.length === 0) return '';
  let d = `M${n(ps[0].x)},${n(ps[0].y)}`;
  for (let i = 1; i < ps.length - 1; i++) {
    const a = ps[i - 1], b = ps[i], c = ps[i + 1];
    const l1 = Math.hypot(b.x - a.x, b.y - a.y), l2 = Math.hypot(c.x - b.x, c.y - b.y);
    const r = Math.min(radius, l1 / 2, l2 / 2);
    const p1 = { x: b.x + ((a.x - b.x) / l1) * r, y: b.y + ((a.y - b.y) / l1) * r };
    const p2 = { x: b.x + ((c.x - b.x) / l2) * r, y: b.y + ((c.y - b.y) / l2) * r };
    d += ` L${n(p1.x)},${n(p1.y)} Q${n(b.x)},${n(b.y)} ${n(p2.x)},${n(p2.y)}`;
  }
  const last = ps[ps.length - 1];
  d += ` L${n(last.x)},${n(last.y)}`;
  return d;
}

export function renderWire(w: PlacedWire): string {
  return (
    `<g class="wire${cls(w.kind)}${w.back ? ' back' : ''}" data-wire="${esc(w.id)}" data-source="${esc(w.source.node)}" data-sinks="${esc([...new Set(w.sinks.map((k) => k.node))].join(' '))}"${w.cutFrom ? ` data-cut-from="${esc(`wire:${w.cutFrom.node}.${w.cutFrom.port}`)}"` : ''}>` +
    w.paths.map((p) => `<path d="${roundedPath(p)}"${w.back ? ' marker-end="url(#arrow)"' : ''}/>`).join('') +
    w.junctions.map((j) => `<circle class="junction" cx="${n(j.x)}" cy="${n(j.y)}" r="3"/>`).join('') +
    `</g>`
  );
}

export function renderThread(t: PlacedThread): string {
  const a = t.from, b = t.to;
  const mid = t.labelAt;
  let label = '';
  if (t.label) {
    const w = t.label.length * 6.6 + 10;
    label =
      `<rect class="thread-label-bg" x="${n(mid.x - w / 2)}" y="${n(mid.y - 9)}" width="${n(w)}" height="18" rx="9"/>` +
      `<text class="thread-label" x="${n(mid.x)}" y="${n(mid.y)}">${esc(t.label)}</text>`;
  }
  return (
    `<g class="thread${cls(t.kind)}" data-thread="${esc(t.id)}">` +
    `<path d="${roundedPath(t.path, 12)}"/>` +
    `<circle class="thread-end" cx="${n(a.x)}" cy="${n(a.y)}" r="3"/><circle class="thread-end" cx="${n(b.x)}" cy="${n(b.y)}" r="3"/>` +
    label +
    `</g>`
  );
}

export function renderCutStub(p: PlacedNode & { cut: CutStubInfo }): string {
  const c = p.cut;
  return (
    `<g class="cut-stub ${c.end}${cls(c.kind)}" data-node="${esc(p.id)}" data-cut="${esc(c.label)}" data-wire="${esc(`wire:${c.wire.node}.${c.wire.port}`)}">` +
    `<rect x="${n(p.x)}" y="${n(p.y)}" width="${n(p.width)}" height="${n(p.height)}" rx="${n(p.height / 2)}"/>` +
    `<text x="${n(p.x + p.width / 2)}" y="${n(p.y + p.height / 2)}">${esc(c.label)}</text>` +
    `</g>`
  );
}

export const STYLESHEET = `
.mn-svg { font-family: ui-monospace, Menlo, Consolas, monospace; }
.mn-svg .background { fill: #fbfbfa; }
.mn-svg .node-box { fill: #fff; stroke: #333; stroke-width: 1.2; }
.mn-svg .source .node-box { fill: #f2f6fb; }
.mn-svg .sink .node-box { fill: #f6f2fb; }
.mn-svg .flowop .node-box { fill: #eaf5f1; }
.mn-svg .node-label { font-size: 13px; fill: #222; text-anchor: middle; dominant-baseline: central; }
.mn-svg .port { fill: #555; }
.mn-svg .port.kind-flow { fill: #1f7a68; }
.mn-svg .port.kind-case { fill: #7a4fb0; }
.mn-svg .barrier-bar { fill: #333; }
.mn-svg .barrier.alternative .barrier-bar { fill: #7a4fb0; }
.mn-svg .wire-label-text { font-size: 13px; fill: #444; text-anchor: middle; dominant-baseline: central; }
.mn-svg .pass-through { fill: #fff; stroke: #555; stroke-width: 1.4; }
.mn-svg .pass-through.kind-flow { stroke: #1f7a68; stroke-width: 1.8; }
.mn-svg .bracket-shape path { stroke-linejoin: miter; stroke-linecap: butt; }
.mn-svg .symbol-bg { fill: #efefea; }
.mn-svg .symbol-label { font-size: 11px; fill: #666; text-anchor: start; dominant-baseline: central; font-style: italic; }
.mn-svg .barrier-label { font-size: 11px; fill: #666; text-anchor: end; dominant-baseline: central; font-style: italic; }
.mn-svg .barrier .port { fill: #fff; stroke: #333; stroke-width: 1; }
.mn-svg .wire path { fill: none; stroke: #555; stroke-width: 1.6; }
.mn-svg .wire .junction { fill: #555; }
.mn-svg .wire.kind-flow path { stroke: #1f7a68; stroke-width: 3.2; }
.mn-svg .wire.kind-flow .junction { fill: #1f7a68; r: 4; }
.mn-svg .wire.kind-case path { stroke: #7a4fb0; stroke-width: 2.4; }
.mn-svg .wire.kind-case .junction { fill: #7a4fb0; }
.mn-svg .cut-stub rect { fill: #fff; stroke: #555; stroke-width: 1.4; stroke-dasharray: 3 2; }
.mn-svg .cut-stub text { font-size: 11px; fill: #444; text-anchor: middle; dominant-baseline: central; }
.mn-svg .cut-stub.kind-flow rect { stroke: #1f7a68; stroke-width: 2; }
.mn-svg .cut-stub.kind-flow text { fill: #1f7a68; }
.mn-svg .cut-stub.kind-case rect { stroke: #7a4fb0; }
.mn-svg .cut-stub.kind-case text { fill: #7a4fb0; }
.mn-svg .thread path { fill: none; stroke: #8a8a8a; stroke-width: 2; stroke-dasharray: 2 4; stroke-linecap: round; }
.mn-svg .thread .thread-end { fill: #8a8a8a; }
.mn-svg .thread-label-bg { fill: #f3f3f1; stroke: #8a8a8a; stroke-width: 1; }
.mn-svg .thread-label { font-size: 11px; fill: #444; text-anchor: middle; dominant-baseline: central; }
/* Identity colours: kind tags c1..c8 (validated categorical palette, fixed order); c-other past eight. */
.mn-svg .wire.kind-c1 path { stroke: #257de0; }
.mn-svg .wire.kind-c1 .junction, .mn-svg .port.kind-c1 { fill: #257de0; }
.mn-svg .pass-through.kind-c1, .mn-svg .cut-stub.kind-c1 rect { stroke: #257de0; }
.mn-svg .cut-stub.kind-c1 text { fill: #444; }
.mn-svg .thread.kind-c1 path { stroke: #257de0; }
.mn-svg .thread.kind-c1 .thread-end { fill: #257de0; }
.mn-svg .wire.kind-c2 path { stroke: #f47230; }
.mn-svg .wire.kind-c2 .junction, .mn-svg .port.kind-c2 { fill: #f47230; }
.mn-svg .pass-through.kind-c2, .mn-svg .cut-stub.kind-c2 rect { stroke: #f47230; }
.mn-svg .cut-stub.kind-c2 text { fill: #444; }
.mn-svg .thread.kind-c2 path { stroke: #f47230; }
.mn-svg .thread.kind-c2 .thread-end { fill: #f47230; }
.mn-svg .wire.kind-c3 path { stroke: #00b894; }
.mn-svg .wire.kind-c3 .junction, .mn-svg .port.kind-c3 { fill: #00b894; }
.mn-svg .pass-through.kind-c3, .mn-svg .cut-stub.kind-c3 rect { stroke: #00b894; }
.mn-svg .cut-stub.kind-c3 text { fill: #444; }
.mn-svg .thread.kind-c3 path { stroke: #00b894; }
.mn-svg .thread.kind-c3 .thread-end { fill: #00b894; }
.mn-svg .wire.kind-c4 path { stroke: #f2a600; }
.mn-svg .wire.kind-c4 .junction, .mn-svg .port.kind-c4 { fill: #f2a600; }
.mn-svg .pass-through.kind-c4, .mn-svg .cut-stub.kind-c4 rect { stroke: #f2a600; }
.mn-svg .cut-stub.kind-c4 text { fill: #444; }
.mn-svg .thread.kind-c4 path { stroke: #f2a600; }
.mn-svg .thread.kind-c4 .thread-end { fill: #f2a600; }
.mn-svg .wire.kind-c5 path { stroke: #ee7fac; }
.mn-svg .wire.kind-c5 .junction, .mn-svg .port.kind-c5 { fill: #ee7fac; }
.mn-svg .pass-through.kind-c5, .mn-svg .cut-stub.kind-c5 rect { stroke: #ee7fac; }
.mn-svg .cut-stub.kind-c5 text { fill: #444; }
.mn-svg .thread.kind-c5 path { stroke: #ee7fac; }
.mn-svg .thread.kind-c5 .thread-end { fill: #ee7fac; }
.mn-svg .wire.kind-c6 path { stroke: #008a17; }
.mn-svg .wire.kind-c6 .junction, .mn-svg .port.kind-c6 { fill: #008a17; }
.mn-svg .pass-through.kind-c6, .mn-svg .cut-stub.kind-c6 rect { stroke: #008a17; }
.mn-svg .cut-stub.kind-c6 text { fill: #444; }
.mn-svg .thread.kind-c6 path { stroke: #008a17; }
.mn-svg .thread.kind-c6 .thread-end { fill: #008a17; }
.mn-svg .wire.kind-c7 path { stroke: #6a4ce2; }
.mn-svg .wire.kind-c7 .junction, .mn-svg .port.kind-c7 { fill: #6a4ce2; }
.mn-svg .pass-through.kind-c7, .mn-svg .cut-stub.kind-c7 rect { stroke: #6a4ce2; }
.mn-svg .cut-stub.kind-c7 text { fill: #444; }
.mn-svg .thread.kind-c7 path { stroke: #6a4ce2; }
.mn-svg .thread.kind-c7 .thread-end { fill: #6a4ce2; }
.mn-svg .wire.kind-c8 path { stroke: #ec4647; }
.mn-svg .wire.kind-c8 .junction, .mn-svg .port.kind-c8 { fill: #ec4647; }
.mn-svg .pass-through.kind-c8, .mn-svg .cut-stub.kind-c8 rect { stroke: #ec4647; }
.mn-svg .cut-stub.kind-c8 text { fill: #444; }
.mn-svg .thread.kind-c8 path { stroke: #ec4647; }
.mn-svg .thread.kind-c8 .thread-end { fill: #ec4647; }
.mn-svg .wire.kind-c-other path { stroke: #5b6670; }
.mn-svg .wire.kind-c-other .junction, .mn-svg .port.kind-c-other { fill: #5b6670; }
.mn-svg .pass-through.kind-c-other, .mn-svg .cut-stub.kind-c-other rect { stroke: #5b6670; }
.mn-svg .cut-stub.kind-c-other text { fill: #444; }
.mn-svg .thread.kind-c-other path { stroke: #5b6670; }
.mn-svg .thread.kind-c-other .thread-end { fill: #5b6670; }
`;

export const svgRenderer: Renderer<string> = {
  wire: renderWire,
  cutStub: renderCutStub,
  thread: renderThread,
  assemble: (parts, size) =>
    `<svg xmlns="http://www.w3.org/2000/svg" class="mn-svg" width="${n(size.width)}" height="${n(size.height)}" viewBox="0 0 ${n(size.width)} ${n(size.height)}">` +
    `<style>${STYLESHEET}</style>` +
    `<defs><marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#555"/></marker></defs>` +
    `<rect class="background" width="100%" height="100%"/>` +
    `<g class="wires">${parts.wires.join('')}</g>` +
    `<g class="nodes">${parts.nodes.join('')}</g>` +
    `<g class="threads">${parts.threads.join('')}</g>` +
    `</svg>`,
};
