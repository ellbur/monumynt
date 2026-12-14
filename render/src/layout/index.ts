// The layout pipeline, as pure passes:
//   structure  -> wires (nets), back edges, barrier columns
//   levels     -> level per node (LP), trunk points, ordering constraints per
//                 level; cyclic constraints push a node down a level
//   order      -> left-to-right order per level and of barrier columns
//   xcoord     -> x positions (LP: straight wires, stretchy barriers)
//   route      -> channel tracks, y positions, wire trees, threads

import type { Graph, LayoutResult } from '../model.js';
import { assignLevels } from './levels.js';
import { orderLevels } from './order.js';
import { route, type RouteOptions } from './route.js';
import { buildStructure } from './structure.js';
import { assignX, type XOptions } from './xcoord.js';

export type LayoutOptions = XOptions & RouteOptions;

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
};

export function layout<R>(graph: Graph<R>, options: Partial<LayoutOptions> = {}): LayoutResult {
  const o = { ...defaultLayoutOptions, ...options };
  const s = buildStructure(graph, o);
  const lg = assignLevels(s, graph.constraints ?? []);
  const ord = orderLevels(s, lg);
  const xr = assignX(s, lg, ord, o);
  const placed = route(s, lg, xr, graph.threads ?? [], o, s.warnings);
  return {
    ...placed,
    warnings: s.warnings,
    stats: { crossings: ord.crossings, levels: lg.numLevels },
  };
}
