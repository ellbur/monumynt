// The layout pipeline, as pure passes:
//   structure  -> wires (nets), back edges, barrier columns
//   levels     -> level per node (LP), trunk points, ordering constraints per
//                 level; cyclic constraints push a node down a level
//   order      -> left-to-right order per level and of barrier columns
//   autocut    -> cut wires whose crossings make them not worth drawing in
//                 full; edits the ordered level graph in place
//   xcoord     -> x positions (LP: straight wires, stretchy barriers)
//   route      -> channel tracks, y positions, wire trees, threads

import type { Graph, LayoutResult } from '../model.js';
import { applyCut, chooseCut, defaultAutoCut, type AutoCutOptions } from './autocut.js';
import { assignLevels } from './levels.js';
import { defaultOrderOptions, orderLevels, resweep, type OrderOptions } from './order.js';
import { route, type RouteOptions } from './route.js';
import { buildStructure, edgeKey } from './structure.js';
import { assignX, type XOptions } from './xcoord.js';

export type LayoutOptions = XOptions &
  RouteOptions & {
    /** Automatic cuts; false turns them off. */
    autoCut: false | Partial<AutoCutOptions>;
    ordering: Partial<OrderOptions>;
  };

export const defaultLayoutOptions: LayoutOptions = {
  nodeGap: 28,
  trunkGap: 12,
  trunkNodeGap: 16,
  columnGap: 28,
  barrierPadding: 10,
  minChannel: 28,
  trackGap: 10,
  laneGap: 16,
  margin: 20,
  labelCharWidth: 6.6,
  autoCut: {},
  ordering: {},
};

export function layout<R>(graph: Graph<R>, options: Partial<LayoutOptions> = {}): LayoutResult {
  const o = { ...defaultLayoutOptions, ...options };
  const s = buildStructure(graph, o);
  const lg = assignLevels(s, graph.constraints ?? []);
  const ord = orderLevels(s, lg, { ...defaultOrderOptions, ...o.ordering });

  const autoCuts: LayoutResult['autoCuts'] = [];
  if (o.autoCut !== false) {
    const ac = { ...defaultAutoCut, ...o.autoCut };
    for (let i = 0; i < ac.maxCuts; i++) {
      const cut = chooseCut(s, lg, ord, ac);
      if (!cut) break;
      const label = applyCut(s, lg, ord, cut, o.labelCharWidth);
      autoCuts.push({ label, from: cut.net.source, to: cut.sinks });
    }
    if (ac.mode === 'resweep' && autoCuts.length) resweep(s, lg, ord);
    if (ac.mode === 'relayout' && autoCuts.length) {
      // Same choices, laid out from scratch as hand-marked cuts.
      // Each edge keeps its cut's label, so the stubs match `autoCuts`.
      const marked = new Map(autoCuts.flatMap((c) => c.to.map((t) => [edgeKey(c.from, t), c.label] as const)));
      const g2: Graph<R> = { ...graph, edges: graph.edges.map((e) => { const l = marked.get(edgeKey(e.from, e.to)); return l ? { ...e, cut: l } : e; }) };
      return { ...layout(g2, { ...options, autoCut: false }), autoCuts };
    }
  }

  const xr = assignX(s, lg, ord, o);
  const placed = route(s, lg, xr, graph.threads ?? [], o, s.warnings);
  return {
    ...placed,
    warnings: s.warnings,
    stats: { crossings: ord.crossings, levels: lg.numLevels },
    autoCuts,
  };
}
