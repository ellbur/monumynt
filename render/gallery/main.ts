import { examples } from '../src/examples/index.js';
import { layout } from '../src/layout/index.js';
import { render } from '../src/model.js';
import { svgRenderer } from '../src/svg/index.js';

const app = document.getElementById('app')!;
for (const ex of examples) {
  const sec = document.createElement('section');
  const t0 = performance.now();
  let body: string;
  let stats = '';
  try {
    const lay = layout(ex.graph, ex.options);
    body = render(ex.graph, lay, svgRenderer);
    stats = `${lay.stats.levels} levels · ${lay.stats.crossings} crossings · ${(performance.now() - t0).toFixed(0)} ms` +
      (lay.warnings.length ? ` · ${lay.warnings.join('; ')}` : '');
  } catch (e) {
    body = `<pre>${String(e)}</pre>`;
  }
  sec.innerHTML = `<h2></h2><p></p>${body}<div class="stats"></div>`;
  sec.querySelector('h2')!.textContent = ex.title;
  sec.querySelector('p')!.textContent = ex.description;
  sec.querySelector('.stats')!.textContent = stats;
  app.appendChild(sec);

  // Clicking: elements carry data-node / data-wire attributes.
  const svg = sec.querySelector('svg');
  svg?.addEventListener('click', (ev) => {
    svg.querySelectorAll('.selected').forEach((el) => el.classList.remove('selected'));
    const target = ev.target as Element;
    const wire = target.closest('[data-wire]');
    const node = target.closest('[data-node]');
    if (wire) {
      // A cut wire is several pieces: the trunk, its stubs, and the stretches below the sink stubs.
      const base = wire.getAttribute('data-cut-from') ?? wire.getAttribute('data-wire')!;
      for (const el of svg.querySelectorAll(`[data-wire="${base}"], [data-cut-from="${base}"]`)) el.classList.add('selected');
    }
    else if (node) {
      node.classList.add('selected');
      const id = node.getAttribute('data-node')!;
      for (const w of svg.querySelectorAll('[data-wire]')) {
        const wid = w.getAttribute('data-wire')!;
        if (w.getAttribute("data-source") === id || (w.getAttribute('data-sinks') ?? '').split(' ').includes(id)) w.classList.add('selected');
      }
    }
  });
}
