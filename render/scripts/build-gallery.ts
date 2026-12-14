// Lays out every example and writes out/<name>.svg plus out/index.html.
import { mkdirSync, writeFileSync } from 'node:fs';
import { examples } from '../src/examples/index.js';
import { layout } from '../src/layout/index.js';
import { render } from '../src/model.js';
import { esc, svgRenderer } from '../src/svg/index.js';

mkdirSync('out', { recursive: true });
const cards: string[] = [];
for (const ex of examples) {
  const t0 = performance.now();
  const lay = layout(ex.graph, ex.options);
  const ms = performance.now() - t0;
  const svg = render(ex.graph, lay, svgRenderer);
  writeFileSync(`out/${ex.name}.svg`, svg);
  console.log(`${ex.name.padEnd(24)} levels=${lay.stats.levels} crossings=${lay.stats.crossings}${lay.autoCuts.length ? ` autoCuts=${lay.autoCuts.length}` : ''} ${ms.toFixed(0)}ms${lay.warnings.length ? '  warnings: ' + lay.warnings.join('; ') : ''}`);
  cards.push(`<section><h2>${esc(ex.title)}</h2><p>${esc(ex.description)}</p>${svg}</section>`);
}
writeFileSync(
  'out/index.html',
  `<!DOCTYPE html><meta charset="utf-8"><title>Monumynt layout gallery</title>
<style>body{font-family:system-ui,sans-serif;margin:24px;background:#eee}section{display:inline-block;vertical-align:top;background:#fff;margin:8px;padding:12px 16px;border-radius:8px;max-width:520px}h2{font-size:15px;margin:0 0 4px}p{font-size:13px;color:#555;margin:0 0 10px}</style>
${cards.join('\n')}`,
);
