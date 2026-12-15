// Every example: well formed, compiles to exactly the expected JavaScript,
// and that JavaScript, the reference interpreter and the author's expected
// result all agree on the sample run. Its diagram is accepted by render/.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDiagram } from '../../render/src/dsl/index.js';
import { layout } from '../../render/src/layout/index.js';
import { examplesFiles } from '../scripts/examples.js';
import { check, compile, interpret, toDiagram } from '../src/index.js';
import { examples, externs } from '../src/examples.js';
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

test('EXAMPLES.md and its pictures are up to date (npm run examples)', () => {
  for (const [path, content] of examplesFiles()) assert.equal(readFileSync(resolve(import.meta.dirname, '..', path), 'utf8'), content, `${path} is out of date`);
});
