// A commute of an option flow out of an iter flow: the cases the examples do not cover.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Builder, compile, compileDetails, interpret, interpretIL, toIL, type Program } from '../src/index.js';
import { run } from '../src/run.js';

/** The functions the programs here call, each writing down that it ran. */
const calls = (log: string[]) => ({
  parseNumber: (text: string) => (log.push(`parse ${text}`), /^\d+$/.test(text) ? Number(text) : null),
  format: (n: number) => (log.push(`format ${n}`), `#${n}`),
});

/**
 * Compiled code must be exactly `js`. On each of `inputs` it must agree with
 * both interpreters, and must make exactly the calls the program's meaning
 * needs: each one once, and none that the interpreter did not make.
 */
function expect(program: Program, js: string, inputs: Array<Record<string, any>>) {
  const details = compileDetails(program);
  assert.equal(details.source.trim(), js.trim());
  assert.deepEqual(details.eager, []);
  assert.deepEqual(details.twice, []);
  for (const input of inputs) {
    const needed: string[] = [], ran: string[] = [];
    const meaning = interpret(program, input, calls(needed));
    assert.deepEqual(interpretIL(toIL(program), input, calls([])), meaning);
    assert.deepEqual(run(program, input, calls(ran)), program.outputs.length === 1 ? meaning[program.outputs[0].name] : meaning);
    assert.deepEqual(ran.sort(), [...new Set(needed)].sort());
  }
}

test('no step is every step: an empty list gives an empty list, and one value missing gives null', () => {
  const b = new Builder('allNumbers');
  const line = b.uncollect(b.input('lines'), { name: 'line' });
  const number = b.uncollectNullable(b.field(line.el, 'number'), { name: 'number' });
  const every = b.commute(line.flow, number.flow);
  const program = b.finish({ numbers: b.collectNullable(every.outside, b.collect(every.inside, number.el)) });
  assert.deepEqual(run(program, { lines: [] }, {}), []);
  assert.deepEqual(run(program, { lines: [{ number: 1 }, { number: 0 }] }, {}), [1, 0]);
  assert.equal(run(program, { lines: [{ number: 1 }, {}, { number: 3 }] }, {}), null);
  assert.equal(run(program, { lines: [{ number: null }] }, {}), null);
  for (const lines of [[], [{ number: 1 }, { number: 0 }], [{ number: 1 }, {}, { number: 3 }]] as Array<Array<Record<string, number>>>) assert.deepEqual(interpret(program, { lines }).numbers, run(program, { lines }, {}));
});

test('the test can be a call: nothing after the first value missing is asked', () => {
  const b = new Builder('parsed');
  const text = b.uncollect(b.input('texts'), { name: 'text' });
  const number = b.uncollectNullable(b.call('parseNumber', [text.el]), { name: 'number' });
  const every = b.commute(text.flow, number.flow);
  const program = b.finish({ numbers: b.collectNullable(every.outside, b.collect(every.inside, number.el, { name: 'numbers' })) });
  expect(
    program,
    `
function parsed(texts) {
  let complete = true;
  const numbers = [];
  for (const text of texts) {
    const number = parseNumber(text);
    if (number == null) {
      complete = false;
      break;
    }
    numbers.push(number);
  }
  return complete ? numbers : null;
}
`,
    [{ texts: ['1', '22'] }, { texts: ['1', 'x', '3'] }, { texts: [] }],
  );
  // (the interpreter stops asking there too: that is the meaning, not a trick of the compiled code)
  const log: string[] = [];
  interpret(program, { texts: ['1', 'x', '3'] }, calls(log));
  assert.deepEqual(log, ['parse 1', 'parse x']);
});

test('costly work on the values waits until every one is known to be there; the list of the values is the list it walks', () => {
  const b = new Builder('labels');
  const line = b.uncollect(b.input('lines'), { name: 'line' });
  const number = b.uncollectNullable(b.field(line.el, 'number'), { name: 'number' });
  const every = b.commute(line.flow, number.flow);
  const numbers = b.collect(every.inside, number.el, { name: 'numbers' });
  const program = b.finish({
    numbers: b.collectNullable(every.outside, numbers),
    labels: b.collectNullable(every.outside, b.collect(every.inside, b.call('format', [number.el]))),
  });
  expect(
    program,
    `
function labels(lines) {
  let complete = true;
  const numbers = [];
  for (const line of lines) {
    const number = line.number;
    if (number == null) {
      complete = false;
      break;
    }
    numbers.push(number);
  }
  let numbers2 = null;
  let labels2 = null;
  if (complete) {
    const list = [];
    for (const number of numbers) {
      list.push(format(number));
    }
    numbers2 = numbers;
    labels2 = list;
  }
  return { numbers: numbers2, labels: labels2 };
}
`,
    [{ lines: [{ number: 1 }, { number: 2 }] }, { lines: [{ number: 1 }, {}, { number: 3 }] }, { lines: [] }],
  );
  // (one value missing: nothing was formatted, not even the first)
  const log: string[] = [];
  assert.deepEqual(run(program, { lines: [{ number: 1 }, {}] }, calls(log)), { numbers: null, labels: null });
  assert.deepEqual(log, []);
});

test('a collect of the flow as it was runs to the end in a `for` of its own, and the loop that stops walks its list', () => {
  const b = new Builder('both');
  const text = b.uncollect(b.input('texts'), { name: 'text' });
  const parsed = b.call('parseNumber', [text.el]);
  const number = b.uncollectNullable(parsed, { name: 'number' });
  const every = b.commute(text.flow, number.flow);
  expect(
    b.finish({ parsed: b.collect(text.flow, parsed), numbers: b.collectNullable(every.outside, b.collect(every.inside, number.el)) }),
    `
function both(texts) {
  const parsed = [];
  for (const text of texts) {
    parsed.push(parseNumber(text));
  }
  let complete = true;
  const list = [];
  for (const item of parsed) {
    if (item == null) {
      complete = false;
      break;
    }
    list.push(item);
  }
  const numbers = complete ? list : null;
  return { parsed, numbers };
}
`,
    [{ texts: ['1', '22'] }, { texts: ['1', 'x', '3'] }, { texts: [] }],
  );
});

test('a commute collected inside another loop gives each row its own answer', () => {
  const b = new Builder('perRow');
  const row = b.uncollect(b.input('rows'), { name: 'row' });
  const cell = b.uncollect(row.el, { name: 'cell' });
  const there = b.uncollectNullable(cell.el, { name: 'value' });
  const rowDone = b.commute(cell.flow, there.flow);
  const cells = b.collect(rowDone.inside, b.call('format', [there.el]), { name: 'cells' });
  const program = b.finish({ rows: b.collect(row.flow, b.collectNullable(rowDone.outside, cells)) });
  expect(
    program,
    `
function perRow(rows) {
  const rows2 = [];
  for (const row of rows) {
    let complete = true;
    for (const cell of row) {
      if (cell == null) {
        complete = false;
        break;
      }
    }
    let found = null;
    if (complete) {
      const cells = [];
      for (const cell of row) {
        cells.push(format(cell));
      }
      found = cells;
    }
    rows2.push(found);
  }
  return rows2;
}
`,
    [{ rows: [[1, 2], [3, null, 4], []] }, { rows: [] }],
  );
  assert.deepEqual(run(program, { rows: [[1, 2], [3, null, 4], []] }, calls([])), [['#1', '#2'], null, []]);
});

test('two commutes of one flow are two loops, each stopping where its own value is missing', () => {
  const b = new Builder('twoTests');
  const line = b.uncollect(b.input('lines'), { name: 'line' });
  const number = b.uncollectNullable(b.field(line.el, 'number'), { name: 'number' });
  const label = b.uncollectNullable(b.field(line.el, 'label'), { name: 'label' });
  const numbered = b.commute(line.flow, number.flow, { name: 'numbered' });
  const labelled = b.commute(line.flow, label.flow, { name: 'labelled' });
  const program = b.finish({
    numbers: b.collectNullable(numbered.outside, b.collect(numbered.inside, number.el)),
    labels: b.collectNullable(labelled.outside, b.collect(labelled.inside, label.el)),
  });
  expect(
    program,
    `
function twoTests(lines) {
  let numbered = true;
  const list = [];
  for (const line of lines) {
    const number = line.number;
    if (number == null) {
      numbered = false;
      break;
    }
    list.push(number);
  }
  const numbers = numbered ? list : null;
  let labelled = true;
  const list2 = [];
  for (const line of lines) {
    const label = line.label;
    if (label == null) {
      labelled = false;
      break;
    }
    list2.push(label);
  }
  const labels = labelled ? list2 : null;
  return { numbers, labels };
}
`,
    [{ lines: [{ number: 1, label: 'a' }, { label: 'b' }] }, { lines: [{ number: 1 }, { number: 2, label: 'b' }] }, { lines: [] }],
  );
  assert.deepEqual(run(program, { lines: [{ number: 1, label: 'a' }, { label: 'b' }] }, {}), { numbers: null, labels: ['a', 'b'] });
});

test('a loop that stops waits like any loop: wanted in one case of a split, it is written in that case', () => {
  const b = new Builder('inCase');
  const line = b.uncollect(b.input('lines'), { name: 'line' });
  const number = b.uncollectNullable(b.call('parseNumber', [b.field(line.el, 'text')]), { name: 'number' });
  const every = b.commute(line.flow, number.flow);
  const strict = b.yesNo(b.input('strict'));
  const numbers = b.collectNullable(every.outside, b.collect(every.inside, number.el, { name: 'numbers' }));
  expect(
    b.finish({ result: b.merge([[strict.yes, numbers], [strict.no, 0]]) }),
    `
function inCase(lines, strict) {
  let result;
  if (strict) {
    let complete = true;
    const numbers = [];
    for (const line of lines) {
      const number = parseNumber(line.text);
      if (number == null) {
        complete = false;
        break;
      }
      numbers.push(number);
    }
    result = complete ? numbers : null;
  } else {
    result = 0;
  }
  return result;
}
`,
    [{ strict: true, lines: [{ text: '1' }, { text: '2' }] }, { strict: true, lines: [{ text: '1' }, { text: 'x' }, { text: '3' }] }, { strict: false, lines: [{ text: '1' }] }],
  );
});

test('a loop over the list made inside the commuted flow runs only if no value was missing', () => {
  const b = new Builder('useList');
  const line = b.uncollect(b.input('lines'), { name: 'line' });
  const number = b.uncollectNullable(b.field(line.el, 'number'), { name: 'number' });
  const every = b.commute(line.flow, number.flow);
  const numbers = b.collect(every.inside, number.el, { name: 'numbers' });
  const each = b.uncollect(numbers, { name: 'n' });
  const program = b.finish({ labels: b.collectNullable(every.outside, b.collect(each.flow, b.call('format', [each.el]))) });
  expect(
    program,
    `
function useList(lines) {
  let complete = true;
  const numbers = [];
  for (const line of lines) {
    const number = line.number;
    if (number == null) {
      complete = false;
      break;
    }
    numbers.push(number);
  }
  let labels = null;
  if (complete) {
    const list = [];
    for (const n of numbers) {
      list.push(format(n));
    }
    labels = list;
  }
  return labels;
}
`,
    [{ lines: [{ number: 1 }, { number: 2 }] }, { lines: [{ number: 1 }, {}] }, { lines: [] }],
  );
  assert.equal(compile(program).includes('once'), false);
});

test('two commutes on one value in a loop that needs its own total: a saved cell and the value worked out again keep apart', () => {
  // (found by the random sweep: both were named alike in one block, so the list for the last loop was handed the
  // plain value where a cell was expected)
  const b = new Builder('offsets');
  const y = b.uncollect(b.input('ys'), { name: 'y' });
  const total = b.sum(b.collect(y.flow, b.binary('-', b.binary('*', y.el, y.el), y.el)));
  const shifted = b.binary('+', y.el, total);
  const twice = b.binary('+', shifted, y.el);
  const total2 = b.sum(b.collect(y.flow, twice));
  const first = b.uncollectNullable(shifted);
  const one = b.commute(y.flow, first.flow);
  const second = b.uncollectNullable(shifted);
  const two = b.commute(y.flow, second.flow);
  const program = b.finish({
    offsets: b.collectNullable(two.outside, b.collect(two.inside, b.binary('-', second.el, total2))),
    spread: b.collectNullable(one.outside, b.sum(b.collect(one.inside, b.binary('-', twice, twice)))),
  });
  for (const ys of [[1, 2, 3], [4], []]) {
    const meaning = interpret(program, { ys });
    assert.deepEqual(run(program, { ys }, {}), meaning);
    assert.deepEqual(interpretIL(toIL(program), { ys }), meaning);
  }
  assert.deepEqual(run(program, { ys: [1, 2, 3] }, {}), { offsets: [-27, -26, -25], spread: 0 });
});

test('two lists saved by one loop, each read by a loop that may stop: neither vouches for the other, and the compiler says it is not sure', () => {
  // (found by the random sweep. The loop is split three ways, so a first loop saves each step's result for the
  // others. A result of an inner loop cannot be held yet, so it is worked out on every step, and the loops that
  // read it may stop before the end. That can be work for nothing, and it has to be reported.)
  const b = new Builder('worth');
  const piece = b.uncollect(b.input('pieces'), { name: 'piece' });
  const rate = b.call('parseNumber', [b.input('text')], { name: 'rate' });
  const there = b.uncollectNullable(piece.el);
  const kind = b.tagged(there.el, 'kind', ['special', 'plain']);
  const worth = b.merge([[kind.special.case, rate], [kind.plain.case, 1]]);
  const found = b.collectNullable(there.flow, worth, { name: 'found' });
  const allThere = b.commute(piece.flow, there.flow);
  const first = b.uncollectNullable(found);
  const one = b.commute(piece.flow, first.flow);
  const second = b.uncollectNullable(found);
  const two = b.commute(piece.flow, second.flow);
  const program = b.finish({
    marks: b.collectNullable(allThere.outside, b.collectNullable(one.outside, b.collect(one.inside, 0))),
    total: b.collectNullable(two.outside, b.sum(b.collect(two.inside, found))),
  });
  const samples = [[{ kind: 'plain' }, { kind: 'special' }], [null, { kind: 'special' }], [{ kind: 'special' }, null], []];
  for (const pieces of samples) {
    const needed: string[] = [], ran: string[] = [];
    const meaning = interpret(program, { pieces, text: '7' }, calls(needed));
    assert.deepEqual(run(program, { pieces, text: '7' }, calls(ran)), meaning);
    assert.deepEqual(interpretIL(toIL(program), { pieces, text: '7' }, calls([])), meaning);
    assert.ok(ran.length <= 1);
  }
  assert.deepEqual(run(program, { pieces: samples[0], text: '7' }, calls([])), { marks: [0, 0], total: 8 });
  // the second sample needs no rate at all (the first piece is missing, so nothing after it is asked about)
  const needed: string[] = [];
  interpret(program, { pieces: samples[1], text: '7' }, calls(needed));
  assert.deepEqual(needed, []);
  assert.notDeepEqual(compileDetails(program).eager, []);
});
