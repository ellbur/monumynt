// The intermediate language: the front end must say the same thing the
// diagram does. Checked by running both interpreters, one that reads the
// diagram and one that reads the intermediate language, and comparing what
// they give and which steps of which nodes they had to work out.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flatten, interpret, interpretIL, nest, toIL } from '../src/index.js';
import { examples, externs } from '../src/examples.js';

for (const example of examples) {
  test(`${example.program.name}: the intermediate language means what the diagram means`, () => {
    const fn = toIL(example.program);
    for (const sample of [example.inputs, Object.fromEntries(Object.keys(example.inputs).map((k) => [k, Array.isArray(example.inputs[k]) ? [] : example.inputs[k]]))]) {
      const asked = new Set<string>(), askedIL = new Set<string>();
      const meaning = interpret(example.program, sample, externs, (node, step) => asked.add(`${node}@${step}`));
      // (an id with a colon in it is a piece the front end made for a stop: no node of the diagram)
      assert.deepEqual(interpretIL(fn, sample, externs, (id, step) => void (id.includes(':') || askedIL.add(`${id}@${step}`))), meaning);
      assert.deepEqual([...askedIL].sort(), [...asked].sort());
      // and the table form holds the same function
      assert.deepEqual(interpretIL(nest(flatten(fn)), sample, externs), meaning);
    }
  });
}
