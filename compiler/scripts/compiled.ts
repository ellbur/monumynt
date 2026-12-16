// Keeps the compiled code shown in the design docs up to date.
//
//   npm run compiled                        # every .md file under plans/
//   npm run compiled -- ../plans/flows.md   # just these files
//   npx tsx scripts/compiled.ts --check     # change nothing; fail if anything is out of date
//
// A doc asks for the code of a program with a comment line, followed by a
// `js` block that this script fills in:
//
//   <!-- compiled: fahrenheit -->
//   ```js
//   ...
//   ```
//
// The name is a program in src/figures.ts or an example in src/examples.ts.
// If the same doc has a ```diagram block with that name, the block's text is
// written from the program too, so the picture and the code are always of
// the same program. (render/'s `npm run diagrams` then draws it.)

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { toDiagram } from '../src/diagram.js';
import { figureNamed } from '../src/figures.js';
import { compile } from '../src/pipeline.js';

const MARK = /^<!--\s*compiled:\s*([A-Za-z0-9_-]+)\s*-->\s*$/;
const DIAGRAM = /^```diagram\s+([A-Za-z0-9_-]+)\s*$/;

/** The doc with its compiled blocks, and the diagrams that go with them, written afresh. Throws on a name nothing has. */
export function withCompiled(text: string, where = 'the doc'): string {
  const lines = text.split('\n');
  const out: string[] = [];
  const asked = new Set<string>();
  for (const line of lines) {
    const m = MARK.exec(line);
    if (m) asked.add(m[1]);
  }
  const program = (name: string, at: number) => figureNamed(name)?.program ?? fail(`${where}:${at + 1}: no program is named ${name} (see src/figures.ts)`);
  const closing = (from: number) => {
    let end = from;
    while (end < lines.length && lines[end].trim() !== '```') end++;
    if (end >= lines.length) fail(`${where}:${from}: a block has no closing fence`);
    return end;
  };
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    const mark = MARK.exec(lines[i]), diagram = DIAGRAM.exec(lines[i]);
    if (mark) {
      let open = i + 1;
      while (open < lines.length && lines[open].trim() === '') open++;
      if (lines[open]?.trim() !== '```js') fail(`${where}:${i + 1}: \`compiled: ${mark[1]}\` must be followed by a \`\`\`js block`);
      const end = closing(open + 1);
      out.push('```js', compile(program(mark[1], i)).trimEnd(), '```');
      i = end;
    } else if (diagram && asked.has(diagram[1])) {
      const end = closing(i + 1);
      out.push(toDiagram(program(diagram[1], i)).trimEnd(), '```');
      i = end;
    }
  }
  return out.join('\n');
}

const fail = (message: string): never => {
  throw new Error(message);
};

/** The design docs: every .md file directly under plans/. */
export function planDocs(): string[] {
  const dir = resolve(import.meta.dirname, '../../plans');
  return readdirSync(dir).filter((name) => name.endsWith('.md')).sort().map((name) => join(dir, name));
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const named = args.filter((a) => a !== '--check').map((a) => resolve(a));
  const files = named.length ? named : planDocs();
  let stale = 0, blocks = 0;
  for (const file of files) {
    const text = readFileSync(file, 'utf8'), say = relative(process.cwd(), file);
    const next = withCompiled(text, say);
    blocks += text.split('\n').filter((line) => MARK.test(line)).length;
    if (next === text) continue;
    stale++;
    if (check) console.error(`${say} is out of date`);
    else {
      writeFileSync(file, next);
      console.log(`updated ${say}`);
    }
  }
  if (check && stale) {
    console.error('run `npm run compiled` in compiler/, then `npm run diagrams` in render/');
    process.exit(1);
  }
  console.log(`${blocks} compiled block(s)${stale ? '' : ', all up to date'}`);
}
