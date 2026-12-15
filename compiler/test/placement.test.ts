// Where statements go: the cases the examples do not cover.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Builder, compile, interpret, type Program } from '../src/index.js';
import { externs } from '../src/examples.js';
import { run } from '../src/run.js';

/** Compiled code must be exactly `js`, and must agree with the interpreter on `inputs`. */
function expect(program: Program, js: string, inputs: Record<string, any>) {
  assert.equal(compile(program).trim(), js.trim());
  const meaning = interpret(program, inputs, externs);
  assert.deepEqual(run(program, inputs, externs), program.outputs.length === 1 ? meaning[program.outputs[0].name] : meaning);
}

test('a node nothing uses is not emitted', () => {
  const b = new Builder('kept');
  const x = b.uncollect(b.input('xs'));
  b.collect(x.flow, b.binary('-', x.el, 1)); // goes nowhere
  b.call('sum', [b.input('ys')]); // goes nowhere
  expect(
    b.finish({ result: b.collect(x.flow, b.binary('+', x.el, 1)) }),
    `
function kept(xs, ys) {
  const result = [];
  for (const x of xs) {
    result.push(x + 1);
  }
  return result;
}
`,
    { xs: [1, 2], ys: [3] },
  );
});

test('three passes over one flow, each needing the one before', () => {
  const b = new Builder('centred');
  const x = b.uncollect(b.input('xs'));
  const mean = b.binary('/', b.call('sum', [b.collect(x.flow, x.el, { name: 'copy' })]), b.field(b.input('xs'), 'length'), { name: 'mean' });
  const offset = b.binary('-', x.el, mean);
  const spread = b.call('sum', [b.collect(x.flow, b.binary('*', offset, offset), { name: 'squares' })], { name: 'spread' });
  expect(
    b.finish({ result: b.collect(x.flow, b.binary('/', offset, spread)) }),
    `
function centred(xs) {
  const copy = [];
  for (const x of xs) {
    copy.push(x);
  }
  const mean = sum(copy) / xs.length;
  const squares = [];
  for (const x of xs) {
    const t1 = x - mean;
    squares.push(t1 * t1);
  }
  const spread = sum(squares);
  const result = [];
  for (const x of xs) {
    result.push((x - mean) / spread);
  }
  return result;
}
`,
    { xs: [1, 2, 6] },
  );
});

test('collects that can share a pass do, even when another has to wait', () => {
  const b = new Builder('passes');
  const x = b.uncollect(b.input('xs'));
  const total = b.call('sum', [b.collect(x.flow, x.el, { name: 'copy' })], { name: 'total' });
  expect(
    b.finish({
      negated: b.collect(x.flow, b.unary('-', x.el)),
      shares: b.collect(x.flow, b.binary('/', x.el, total)),
    }),
    `
function passes(xs) {
  const copy = [];
  const negated = [];
  for (const x of xs) {
    copy.push(x);
    negated.push(-x);
  }
  const total = sum(copy);
  const shares = [];
  for (const x of xs) {
    shares.push(x / total);
  }
  return { negated, shares };
}
`,
    { xs: [1, 3] },
  );
});

test('an inner loop splits into two passes inside the outer loop', () => {
  // Per row: each cell as a share of its row's total, all rows flattened into one list.
  const b = new Builder('rowShares');
  const row = b.uncollect(b.input('rows'));
  const cell = b.uncollect(row.el, { name: 'cell' });
  const total = b.call('sum', [b.collect(cell.flow, b.call('Math.abs', [cell.el]), { name: 'sizes' })], { name: 'total' });
  expect(
    b.finish({ result: b.collect(b.join(row.flow, cell.flow), b.binary('/', cell.el, total)) }),
    `
function rowShares(rows) {
  const result = [];
  for (const row of rows) {
    const sizes = [];
    for (const cell of row) {
      sizes.push(Math.abs(cell));
    }
    const total = sum(sizes);
    for (const cell of row) {
      result.push(cell / total);
    }
  }
  return result;
}
`,
    { rows: [[1, -3], [5]] },
  );
});

test('a list walked by an inner loop is worked out before the outer loop when it can be', () => {
  const b = new Builder('grid');
  const x = b.uncollect(b.input('xs'));
  const y = b.uncollect(b.method(b.input('ys'), 'slice', [1]), { within: x.flow, name: 'y' });
  expect(
    b.finish({ result: b.collect(b.join(x.flow, y.flow), b.binary('*', x.el, y.el)) }),
    `
function grid(xs, ys) {
  const t1 = ys.slice(1);
  const result = [];
  for (const x of xs) {
    for (const y of t1) {
      result.push(x * y);
    }
  }
  return result;
}
`,
    { xs: [2, 3], ys: [0, 10, 100] },
  );
});

test('a list walked once is written in the loop header', () => {
  const b = new Builder('tail');
  const x = b.uncollect(b.method(b.input('xs'), 'slice', [1]), { name: 'x' });
  expect(
    b.finish({ result: b.collect(x.flow, x.el) }),
    `
function tail(xs) {
  const result = [];
  for (const x of xs.slice(1)) {
    result.push(x);
  }
  return result;
}
`,
    { xs: [1, 2, 3] },
  );
});

test('one list per outer step, of a value from the outer flow', () => {
  const b = new Builder('repeat');
  const x = b.uncollect(b.input('xs'));
  const n = b.uncollect(b.input('ns'), { within: x.flow });
  expect(
    b.finish({ result: b.collect(x.flow, b.collect(n.flow, x.el)) }),
    `
function repeat(xs, ns) {
  const result = [];
  for (const x of xs) {
    const list = [];
    for (const n of ns) {
      list.push(x);
    }
    result.push(list);
  }
  return result;
}
`,
    { xs: ['a', 'b'], ns: [0, 0] },
  );
});

test('outputs: inputs, constants, one value under two names, one expression', () => {
  const b = new Builder('outs');
  const n = b.field(b.input('xs'), 'length');
  expect(b.finish({ a: n, b: n, same: b.input('k'), fixed: 7 }), `
function outs(xs, k) {
  const a = xs.length;
  return { a, b: a, same: k, fixed: 7 };
}
`, { xs: [1, 2], k: 5 });

  const c = new Builder('one');
  expect(c.finish({ result: c.binary('*', c.binary('+', c.input('p'), 1), c.binary('-', c.input('q'), 1)) }), `
function one(p, q) {
  return (p + 1) * (q - 1);
}
`, { p: 2, q: 5 });
});

test('names never clash with inputs, called functions, or each other', () => {
  const b = new Builder('names');
  const item = b.input('item');
  const x = b.uncollect(b.input('data')); // would be `item`
  const y = b.uncollect(b.input('more')); // would be `item` too
  const sum = b.call('sum', [b.collect(x.flow, b.binary('+', x.el, item))], { name: 'sum' });
  expect(b.finish({ result: b.collect(y.flow, b.binary('+', y.el, sum)) }), `
function names(item, data, more) {
  const list = [];
  for (const item2 of data) {
    list.push(item2 + item);
  }
  const sum2 = sum(list);
  const result = [];
  for (const item3 of more) {
    result.push(item3 + sum2);
  }
  return result;
}
`, { item: 1, data: [1, 2], more: [10] });
});

test('brackets only where precedence needs them', () => {
  const b = new Builder('brackets');
  const [p, q, r] = ['p', 'q', 'r'].map((n) => b.input(n));
  expect(
    b.finish({
      a: b.binary('-', p, b.binary('-', q, r)),
      b: b.binary('-', b.binary('-', p, q), r),
      c: b.binary('**', b.unary('-', p), 2),
      d: b.binary('**', p, b.binary('**', q, r)),
      e: b.binary('??', b.binary('||', p, q), r),
      f: b.method(b.binary('+', p, q), 'toFixed', [2]),
      g: b.unary('-', b.unary('-', p)),
      h: b.field(b.lit('it\'s'), 'length'),
    }),
    `
function brackets(p, q, r) {
  const a = p - (q - r);
  const b = p - q - r;
  const c = (-p) ** 2;
  const d = p ** q ** r;
  const e = (p || q) ?? r;
  const f = (p + q).toFixed(2);
  const g = - -p;
  const h = 'it\\'s'.length;
  return { a, b, c, d, e, f, g, h };
}
`,
    { p: 2, q: 3, r: 2 },
  );
});
