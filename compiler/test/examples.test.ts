// Every example: well formed, compiles to exactly the expected JavaScript,
// and that JavaScript, the reference interpreter and the author's expected
// result all agree on the sample run. Its diagram is accepted by render/.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDiagram } from '../../render/src/dsl/index.js';
import { layout } from '../../render/src/layout/index.js';
import { planDocs, withCompiled } from '../scripts/compiled.js';
import { examplesFiles } from '../scripts/examples.js';
import { check, compile, compileDetails, interpret, toDiagram } from '../src/index.js';
import { examples, externs } from '../src/examples.js';
import { figures } from '../src/figures.js';
import { run } from '../src/run.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

for (const ex of examples) {
  const { program } = ex;
  test(`${program.name}: ${ex.title}`, () => {
    assert.deepEqual(check(program), []);
    assert.equal(compile(program).trim(), ex.js.trim());

    assert.deepEqual(run(program, ex.inputs, externs), ex.result);
    const meaning = interpret(program, ex.inputs, externs);
    assert.deepEqual(program.outputs.length === 1 ? meaning[program.outputs[0].name] : meaning, ex.result);

    const { graph } = parseDiagram(toDiagram(program));
    assert.deepEqual(layout(graph).warnings, []);
  });
}

test('the compiled code shown in the design docs is up to date (npm run compiled)', () => {
  for (const doc of planDocs()) {
    const text = readFileSync(doc, 'utf8');
    assert.equal(withCompiled(text, doc), text, `${doc} is out of date: run \`npm run compiled\`, then \`npm run diagrams\` in render/`);
  }
});

test('the programs shown in the design docs do what their diagrams say', () => {
  for (const figure of figures) {
    const meaning = interpret(figure.program, figure.inputs, { ...externs, ...figure.externs });
    const outputs = figure.program.outputs;
    assert.deepEqual(run(figure.program, figure.inputs, { ...externs, ...figure.externs }), outputs.length === 1 ? meaning[outputs[0].name] : meaning, figure.program.name);
    assert.deepEqual(compileDetails(figure.program).eager, [], figure.program.name);
  }
});

test('EXAMPLES.md and its pictures are up to date (npm run examples)', () => {
  for (const [path, content] of examplesFiles()) assert.equal(readFileSync(resolve(import.meta.dirname, '..', path), 'utf8'), content, `${path} is out of date`);
});
