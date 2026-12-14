// Experiments on the ordering heuristic, measured on finished geometry.
import { examples } from '../src/examples/index.js';
import { randomGraph } from '../src/examples/random.js';
import { layout, type LayoutOptions } from '../src/layout/index.js';
import type { Graph } from '../src/model.js';
import { metrics } from './metrics.js';

const strip = (g: Graph<string>): Graph<string> => ({ ...g, edges: g.edges.map(({ cut, ...e }) => e) });
const cases = [
  ...examples.map((e) => e.graph),
  ...Array.from({ length: 40 }, (_, i) => strip(randomGraph(5000 + i, 12 + (i % 8) * 6))),
];
const variants: Record<string, Partial<LayoutOptions>> = {
  baseline: { autoCut: false },
  'starts=64': { autoCut: false, ordering: { starts: 64 } },
  sifting: { autoCut: false, ordering: { sifting: true } },
  median: { autoCut: false, ordering: { average: 'median' } },
  'up first': { autoCut: false, ordering: { firstSweep: 'up' } },
  'median+up': { autoCut: false, ordering: { average: 'median', firstSweep: 'up' } },
  'median+sifting': { autoCut: false, ordering: { average: 'median', sifting: true } },
};
for (const [name, opts] of Object.entries(variants)) {
  let geo = 0, internal = 0, ms = 0, ink = 0;
  for (const g of cases) {
    const t0 = performance.now();
    const lay = layout(g, opts);
    ms += performance.now() - t0;
    const m = metrics(lay);
    geo += m.crossings;
    ink += m.ink;
    internal += lay.stats.crossings;
  }
  console.log(`${name.padEnd(12)} order-step crossings=${internal}  drawn crossings=${geo}  ink=${ink}  time=${ms.toFixed(0)}ms`);
}
