// Empirical comparison: no automatic cuts vs. incremental cuts vs. the same
// cuts with a full re-layout. Measured on the finished geometry.
import { examples } from '../src/examples/index.js';
import { randomGraph } from '../src/examples/random.js';
import { layout } from '../src/layout/index.js';
import type { Graph } from '../src/model.js';
import { metrics } from './metrics.js';

const stripCuts = (g: Graph<string>): Graph<string> => ({ ...g, edges: g.edges.map(({ cut, ...e }) => e) });
const cases: Array<{ name: string; graph: Graph<string> }> = [
  ...examples.map((e) => ({ name: e.name, graph: e.graph })),
  ...Array.from({ length: 40 }, (_, i) => ({ name: `random-${i}`, graph: stripCuts(randomGraph(5000 + i, 12 + (i % 8) * 6)) })),
];

const modes = {
  off: { autoCut: false as const },
  incremental: { autoCut: { mode: 'incremental' as const } },
  resweep: { autoCut: { mode: 'resweep' as const } },
  relayout: { autoCut: { mode: 'relayout' as const } },
};
const totals: Record<string, { crossings: number; ink: number; area: number; cuts: number; ms: number }> = {};
for (const m of Object.keys(modes)) totals[m] = { crossings: 0, ink: 0, area: 0, cuts: 0, ms: 0 };
const rows: string[] = [];
let incBetter = 0, relBetter = 0, same = 0, compared = 0, rsBetter = 0, rsWorse = 0, rsSame = 0;
for (const c of cases) {
  const r: Record<string, ReturnType<typeof metrics> & { ms: number }> = {};
  for (const [m, opts] of Object.entries(modes)) {
    const t0 = performance.now();
    const lay = layout(c.graph, opts);
    const ms = performance.now() - t0;
    r[m] = { ...metrics(lay), ms };
    for (const k of ['crossings', 'ink', 'area', 'cuts', 'ms'] as const) totals[m][k] += r[m][k];
  }
  if (r.incremental.cuts > 0) {
    compared++;
    if (r.incremental.crossings < r.relayout.crossings) incBetter++;
    else if (r.incremental.crossings > r.relayout.crossings) relBetter++;
    else same++;
    if (r.resweep.crossings < r.relayout.crossings) rsBetter++;
    else if (r.resweep.crossings > r.relayout.crossings) rsWorse++;
    else rsSame++;
    rows.push(
      `${c.name.padEnd(22)} cuts=${r.incremental.cuts}  crossings off/inc/sweep/re ${r.off.crossings}/${r.incremental.crossings}/${r.resweep.crossings}/${r.relayout.crossings}` +
        `  ink ${r.off.ink}/${r.incremental.ink}/${r.relayout.ink}  area ${r.off.area}/${r.incremental.area}/${r.relayout.area}`,
    );
  }
}
if (process.argv.includes('-v')) console.log(rows.join('\n'));
console.log(`\n${cases.length} graphs, ${compared} got automatic cuts`);
for (const [m, t] of Object.entries(totals))
  console.log(`${m.padEnd(12)} crossings=${t.crossings}  ink=${t.ink}  area=${t.area}k  cuts=${t.cuts}  time=${t.ms.toFixed(0)}ms`);
console.log(`incremental vs relayout on crossings (graphs with cuts): incremental better ${incBetter}, relayout better ${relBetter}, equal ${same}`);
console.log(`resweep vs relayout on crossings (graphs with cuts): resweep better ${rsBetter}, relayout better ${rsWorse}, equal ${rsSame}`);
