// Renders the ```diagram blocks in markdown files to SVG.
//
//   npm run diagrams                      # every .md file in the repository
//   npm run diagrams -- ../plans/foo.md   # just these files
//   npm run diagrams -- --check           # change nothing; fail if anything is out of date
//
// Each block becomes diagrams/<name>.svg next to its document, where <name>
// is the word after `diagram` in the fence (```diagram map-collect), or
// <document>-<n> for the n-th block. An image link to it is kept on the
// line after the block, so the source and the picture sit together.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DiagramError, parseDiagram } from '../src/dsl/index.js';
import { layout } from '../src/layout/index.js';
import { render } from '../src/model.js';
import { svgRenderer } from '../src/svg/index.js';

const args = process.argv.slice(2);
const check = args.includes('--check');
const repo = resolve(import.meta.dirname, '../..');
const files = args.filter((a) => a !== '--check').map((a) => resolve(a));

function findMarkdown(dir: string, out: string[]) {
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.') || name === 'node_modules' || name === 'lib' || name === 'dist' || name === 'out') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) findMarkdown(p, out);
    else if (name.endsWith('.md')) out.push(p);
  }
}
if (files.length === 0) findMarkdown(repo, files);

const FENCE = /^```diagram(?:\s+([A-Za-z0-9_-]+))?\s*$/;
const LINK = /^!\[diagram[^\]]*\]\([^)]*\)\s*$/;

let stale = 0, errors = 0, rendered = 0;
const say = (p: string) => relative(process.cwd(), p);

for (const file of files) {
  const text = readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const out: string[] = [];
  const doc = basename(file, '.md');
  const names = new Set<string>();
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = FENCE.exec(lines[i]);
    out.push(lines[i]);
    if (!m) continue;
    const start = i;
    let end = i + 1;
    while (end < lines.length && lines[end].trim() !== '```') end++;
    if (end >= lines.length) {
      console.error(`${say(file)}:${start + 1}: diagram block has no closing fence`);
      errors++;
      continue;
    }
    out.push(...lines.slice(start + 1, end + 1));
    i = end;
    count++;
    const name = m[1] ?? `${doc}-${count}`;
    if (names.has(name)) {
      console.error(`${say(file)}:${start + 1}: two diagrams named ${name}`);
      errors++;
    }
    names.add(name);

    // Render.
    const svgPath = join(dirname(file), 'diagrams', `${name}.svg`);
    try {
      const { graph } = parseDiagram(lines.slice(start + 1, end).join('\n'));
      const lay = layout(graph);
      for (const w of lay.warnings) console.warn(`${say(file)}:${start + 1}: warning: ${w}`);
      const svg = render(graph, lay, svgRenderer) + '\n';
      const old = existsSync(svgPath) ? readFileSync(svgPath, 'utf8') : undefined;
      if (old !== svg) {
        stale++;
        if (check) console.error(`${say(svgPath)} is out of date`);
        else {
          mkdirSync(dirname(svgPath), { recursive: true });
          writeFileSync(svgPath, svg);
          console.log(`wrote ${say(svgPath)}`);
        }
      }
      rendered++;
    } catch (e) {
      if (!(e instanceof DiagramError)) throw e;
      console.error(`${say(file)}:${start + 1 + e.line}: ${e.message.replace(/^line \d+: /, '')}`);
      errors++;
    }

    // Keep exactly one image link right after the block (with a blank line between).
    let j = i + 1;
    while (j < lines.length && lines[j].trim() === '') j++;
    if (j < lines.length && LINK.test(lines[j])) i = j;
    out.push('', `![diagram ${name}](diagrams/${name}.svg)`);
    if (i + 1 < lines.length && lines[i + 1].trim() !== '') out.push('');
  }
  const next = out.join('\n');
  if (next !== text) {
    stale++;
    if (check) console.error(`${say(file)} needs its diagram links updated`);
    else {
      writeFileSync(file, next);
      console.log(`updated ${say(file)}`);
    }
  }
}

console.log(`${rendered} diagram(s)${errors ? `, ${errors} error(s)` : ''}${check ? (stale ? `, ${stale} out of date` : ', all up to date') : ''}`);
if (errors || (check && stale)) process.exit(1);
