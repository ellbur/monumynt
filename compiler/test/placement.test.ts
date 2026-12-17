// Where statements go: the cases the examples do not cover.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Builder, compile, compileDetails, interpret, interpretIL, lower, type Program } from '../src/index.js';
import { examples, externs } from '../src/examples.js';
import { run } from '../src/run.js';

/** Compiled code must be exactly `js`, and must agree with the interpreter on `inputs`. */
function expect(program: Program, js: string, inputs: Record<string, any>, more: Record<string, unknown> = {}) {
  assert.equal(compile(program).trim(), js.trim());
  const meaning = interpret(program, inputs, { ...externs, ...more });
  assert.deepEqual(run(program, inputs, { ...externs, ...more }), program.outputs.length === 1 ? meaning[program.outputs[0].name] : meaning);
}

test('a node nothing uses is not emitted', () => {
  const b = new Builder('kept');
  const x = b.uncollect(b.input('xs'));
  b.collect(x.flow, b.binary('-', x.el, 1)); // goes nowhere
  b.sum(b.input('ys')); // goes nowhere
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

test('three loops over one flow, each needing the one before; the third reads what the second saved', () => {
  const b = new Builder('centred');
  const x = b.uncollect(b.input('xs'));
  const mean = b.binary('/', b.sum(b.collect(x.flow, x.el, { name: 'copy' })), b.field(b.input('xs'), 'length'), { name: 'mean' });
  const offset = b.binary('-', x.el, mean);
  const spread = b.sum(b.collect(x.flow, b.binary('*', offset, offset), { name: 'squares' }), { name: 'spread' });
  expect(
    b.finish({ result: b.collect(x.flow, b.binary('/', offset, spread)) }),
    `
function centred(xs) {
  let total = 0;
  for (const x of xs) {
    total += x;
  }
  const mean = total / xs.length;
  let spread = 0;
  const saved = [];
  for (const x of xs) {
    const t1 = x - mean;
    spread += t1 * t1;
    saved.push(t1);
  }
  const result = [];
  for (const t1 of saved) {
    result.push(t1 / spread);
  }
  return result;
}
`,
    { xs: [1, 2, 6] },
  );
});

test('collects that can share a loop do, even when another has to wait; needing only the element, the list is walked again', () => {
  const b = new Builder('passes');
  const x = b.uncollect(b.input('xs'));
  const total = b.sum(b.collect(x.flow, x.el, { name: 'copy' }), { name: 'total' });
  expect(
    b.finish({
      negated: b.collect(x.flow, b.unary('-', x.el)),
      shares: b.collect(x.flow, b.binary('/', x.el, total)),
    }),
    `
function passes(xs) {
  let total = 0;
  const negated = [];
  for (const x of xs) {
    total += x;
    negated.push(-x);
  }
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

test('an inner flow gets its second loop inside the outer loop', () => {
  // Per row: each cell as a share of its row's total, all rows flattened into one list.
  const b = new Builder('rowShares');
  const row = b.uncollect(b.input('rows'));
  const cell = b.uncollect(row.el, { name: 'cell' });
  const total = b.sum(b.collect(cell.flow, b.call('Math.abs', [cell.el]), { name: 'sizes' }), { name: 'total' });
  expect(
    b.finish({ result: b.collect(b.join(row.flow, cell.flow), b.binary('/', cell.el, total)) }),
    `
function rowShares(rows) {
  const result = [];
  for (const row of rows) {
    let total = 0;
    for (const cell of row) {
      total += Math.abs(cell);
    }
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

test('values saved across a flow inside a flow: records per row, each holding the records of its cells', () => {
  const b = new Builder('weighted');
  const row = b.uncollect(b.input('rows'));
  const weight = b.call('Math.sqrt', [b.field(row.el, 'weight')], { name: 'weight' });
  const cell = b.uncollect(b.field(row.el, 'cells'), { name: 'cell' });
  const size = b.binary('*', b.call('Math.abs', [cell.el]), weight, { name: 'size' });
  const total = b.sum(b.collect(b.join(row.flow, cell.flow), size, { name: 'all' }), { name: 'total' });
  const line = b.collect(cell.flow, b.object({ cell: cell.el, share: b.binary('/', size, total), weight }), { name: 'line' });
  expect(
    b.finish({ result: b.collect(row.flow, line) }),
    `
function weighted(rows) {
  let total = 0;
  const savedRows = [];
  for (const row of rows) {
    const weight = Math.sqrt(row.weight);
    const savedCells = [];
    for (const cell of row.cells) {
      const size = Math.abs(cell) * weight;
      total += size;
      savedCells.push({ cell, size });
    }
    savedRows.push({ weight, savedCells });
  }
  const result = [];
  for (const { weight, savedCells } of savedRows) {
    const line = [];
    for (const { cell, size } of savedCells) {
      line.push({ cell, share: size / total, weight });
    }
    result.push(line);
  }
  return result;
}
`,
    { rows: [{ weight: 4, cells: [1, -3] }, { weight: 9, cells: [5] }] },
  );
});

test('a saved value runs once per step, however many loops read it', () => {
  // `weigh` is slow, say. Three loops need its result; it must be called once per x, not three times.
  const b = new Builder('levels');
  const x = b.uncollect(b.input('xs'));
  const weight = b.call('weigh', [x.el], { name: 'weight' });
  const total = b.sum(b.collect(x.flow, weight, { name: 'weights' }), { name: 'total' });
  const share = b.binary('/', weight, total, { name: 'share' });
  const top = b.call('Math.max', [b.sum(b.collect(x.flow, b.binary('*', share, share), { name: 'squares' })), 1], { name: 'top' });
  const program = b.finish({ result: b.collect(x.flow, b.array([weight, share, b.binary('/', share, top)])) });
  let calls = 0;
  const weigh = (n: number) => (calls++, n * 2 + 1);
  const xs = [1, 2, 3, 4];
  assert.deepEqual(run(program, { xs }, { ...externs, weigh }), interpret(program, { xs }, { ...externs, weigh }).result);
  calls = 0;
  run(program, { xs }, { ...externs, weigh });
  assert.equal(calls, xs.length);
  assert.equal(
    compile(program).trim(),
    `
function levels(xs) {
  const weights = [];
  let total = 0;
  for (const x of xs) {
    const weight = weigh(x);
    weights.push(weight);
    total += weight;
  }
  let total2 = 0;
  const savedWeights = [];
  for (const weight of weights) {
    const share = weight / total;
    total2 += share * share;
    savedWeights.push({ weight, share });
  }
  const top = Math.max(total2, 1);
  const result = [];
  for (const { weight, share } of savedWeights) {
    result.push([weight, share, share / top]);
  }
  return result;
}
`.trim(),
  );
});

test('two flows that each wait for a list from the other: one goes first with part of its collects', () => {
  // `scaled` needs the total of ys, and the loop over ys needs `squares`: both lists come from the flow of xs.
  const b = new Builder('knot');
  const x = b.uncollect(b.input('xs'));
  const y = b.uncollect(b.input('ys'));
  const squares = b.collect(x.flow, b.binary('*', x.el, x.el), { name: 'squares' });
  const square = b.uncollect(squares, { within: y.flow, name: 'square' });
  const sums = b.collect(b.join(y.flow, square.flow), b.binary('+', y.el, square.el), { name: 'sums' });
  const total = b.sum(b.collect(y.flow, y.el, { name: 'copy' }), { name: 'total' });
  const scaled = b.collect(x.flow, b.binary('*', x.el, total), { name: 'scaled' });
  expect(
    b.finish({ sums, scaled }),
    `
function knot(xs, ys) {
  const sums = [];
  let total = 0;
  if (ys.length > 0) {
    const squares = [];
    for (const x of xs) {
      squares.push(x * x);
    }
    for (const y of ys) {
      for (const square of squares) {
        sums.push(y + square);
      }
      total += y;
    }
  }
  const scaled = [];
  for (const x of xs) {
    scaled.push(x * total);
  }
  return { sums, scaled };
}
`,
    { xs: [1, 2], ys: [10, 20] },
  );
});

test('the program as rewritten for its second loops means the same as the original', () => {
  for (const example of examples) {
    const lowered = lower(example.program);
    assert.deepEqual(interpretIL(lowered.fn, example.inputs, externs), interpret(example.program, example.inputs, externs), example.program.name);
    assert.equal(lowered.rewrites > 0, ['costShares', 'invoice', 'gridShares', 'feeShares', 'giftShares', 'giftPostage', 'tipShares', 'stockReport', 'deliveryQuote'].includes(example.program.name), example.program.name);
  }
});

test('a list walked by an inner loop is worked out before the outer loop when it can be', () => {
  const b = new Builder('grid');
  const x = b.uncollect(b.input('xs'));
  const y = b.uncollect(b.method(b.input('ys'), 'slice', [1]), { within: x.flow, name: 'y' });
  expect(
    b.finish({ result: b.collect(b.join(x.flow, y.flow), b.binary('*', x.el, y.el)) }),
    `
function grid(xs, ys) {
  const result = [];
  if (xs.length > 0) {
    const t1 = ys.slice(1);
    for (const x of xs) {
      for (const y of t1) {
        result.push(x * y);
      }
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

// -- Waiting until a value is needed --------------------------------------------

const ONCE = `
function once(compute) {
  let ready = false;
  let value;
  return () => {
    if (!ready) {
      value = compute();
      ready = true;
    }
    return value;
  };
}
`;

test('a call made outside a loop and used only inside it is not made when the loop takes no steps', () => {
  const priced = examples.find((e) => e.program.name === 'priced')!.program;
  let calls = 0;
  const loadRates = () => (calls++, { standard: 0.2 });
  assert.deepEqual(run(priced, { region: 'eu', orders: [] }, { loadRates }), []);
  assert.equal(calls, 0);
  assert.deepEqual(run(priced, { region: 'eu', orders: [{ price: 10, band: 'standard' }, { price: 5, band: 'standard' }] }, { loadRates }), [12, 6]);
  assert.equal(calls, 1);
});

test('everything only the loop needs waits in the same block, cheap steps between costly ones included', () => {
  const b = new Builder('capped');
  const rates = b.call('loadRates', [b.input('region')], { name: 'rates' });
  const rate = b.binary('+', 1, b.field(rates, 'standard'), { name: 'rate' });
  const limit = b.call('Math.ceil', [b.call('priceCap', [rate])], { name: 'limit' });
  const order = b.uncollect(b.input('orders'));
  expect(
    b.finish({ result: b.collect(order.flow, b.call('Math.min', [b.binary('*', b.field(order.el, 'price'), rate), limit])) }),
    `
function capped(region, orders) {
  const result = [];
  if (orders.length > 0) {
    const rates = loadRates(region);
    const rate = 1 + rates.standard;
    const limit = Math.ceil(priceCap(rate));
    for (const order of orders) {
      result.push(Math.min(order.price * rate, limit));
    }
  }
  return result;
}
`,
    { region: 'eu', orders: [{ price: 10 }, { price: 200 }] },
    { priceCap: (rate: number) => rate * 100 },
  );
});

test('a costly value that is needed anyway does not wait', () => {
  const b = new Builder('both');
  const rates = b.call('loadRates', [b.input('region')], { name: 'rates' });
  const order = b.uncollect(b.input('orders'));
  expect(
    b.finish({ rates, result: b.collect(order.flow, b.binary('*', b.field(order.el, 'price'), b.field(rates, 'standard'))) }),
    `
function both(region, orders) {
  const rates = loadRates(region);
  const standard = rates.standard;
  const result = [];
  for (const order of orders) {
    result.push(order.price * standard);
  }
  return { rates, result };
}
`,
    { region: 'eu', orders: [{ price: 10 }] },
  );
});

test('the same inside a loop: a call per post that only the post\'s tags need', () => {
  const b = new Builder('tagged');
  const post = b.uncollect(b.input('posts'));
  const slug = b.call('slugify', [b.field(post.el, 'title')], { name: 'slug' });
  const tag = b.uncollect(b.field(post.el, 'tags'), { name: 'tag' });
  let calls = 0;
  const slugify = (title: string) => (calls++, title.toLowerCase());
  const program = b.finish({ result: b.collect(b.join(post.flow, tag.flow), b.binary('+', b.binary('+', slug, '#'), tag.el)) });
  expect(
    program,
    `
function tagged(posts) {
  const result = [];
  for (const post of posts) {
    const tags = post.tags;
    if (tags.length > 0) {
      const slug = slugify(post.title);
      const t1 = slug + '#';
      for (const tag of tags) {
        result.push(t1 + tag);
      }
    }
  }
  return result;
}
`,
    { posts: [{ title: 'Soup', tags: ['food', 'winter'] }, { title: 'Draft', tags: [] }] },
    { slugify },
  );
  calls = 0;
  run(program, { posts: [{ title: 'Soup', tags: ['food', 'winter'] }, { title: 'Draft', tags: [] }] }, { slugify });
  assert.equal(calls, 1); // not for the post without tags
});

test('needed by two unrelated loops: no one list says when, so the value is a `once` cell', () => {
  const b = new Builder('labels');
  const table = b.call('loadTable', [b.input('region')], { name: 'table' });
  const name = b.uncollect(b.input('names'));
  const code = b.uncollect(b.input('codes'));
  const program = b.finish({ byName: b.collect(name.flow, b.index(table, name.el)), byCode: b.collect(code.flow, b.index(table, code.el)) });
  let calls = 0;
  const loadTable = () => (calls++, { a: 'Ann', b: 'Bo', x: 'Ten' });
  expect(
    program,
    `${ONCE}
function labels(region, names, codes) {
  const table = once(() => loadTable(region));
  const byName = [];
  for (const name of names) {
    byName.push(table()[name]);
  }
  const byCode = [];
  for (const code of codes) {
    byCode.push(table()[code]);
  }
  return { byName, byCode };
}
`,
    { region: 'eu', names: ['a', 'b'], codes: ['x'] },
    { loadTable },
  );
  for (const [names, codes, expected] of [[[], [], 0], [['a'], [], 1], [[], ['x'], 1], [['a', 'b'], ['x'], 1]] as const) {
    calls = 0;
    run(program, { region: 'eu', names: [...names], codes: [...codes] }, { loadTable });
    assert.equal(calls, expected);
  }
});

test('a loop whose total is only needed two loops down waits in a `once` cell: no one list says when', () => {
  let calls = 0;
  const weigh = (w: number) => (calls++, w * 2);
  const b = new Builder('shares');
  const row = b.uncollect(b.input('rows'));
  const cell = b.uncollect(row.el, { name: 'cell' });
  const weight = b.uncollect(b.input('weights'));
  const total = b.sum(b.collect(weight.flow, b.call('weigh', [weight.el])), { name: 'total' });
  const program = b.finish({ result: b.collect(b.join(row.flow, cell.flow), b.binary('/', cell.el, total)) });
  expect(
    program,
    `${ONCE}
function shares(rows, weights) {
  const total = once(() => {
    let total = 0;
    for (const weight of weights) {
      total += weigh(weight);
    }
    return total;
  });
  const result = [];
  for (const row of rows) {
    for (const cell of row) {
      result.push(cell / total());
    }
  }
  return result;
}
`,
    { rows: [[3], [], [6, 9]], weights: [1, 2] },
    { weigh },
  );
  assert.deepEqual(compileDetails(program).eager, []);
  // rows with no cells in them need no total: `rows.length > 0` would not have been the right test
  for (const [rows, expected] of [[[], 0], [[[], []], 0], [[[3]], 2], [[[3, 6], [9]], 2]] as [number[][], number][]) {
    calls = 0;
    run(program, { rows, weights: [1, 2] }, { weigh });
    assert.equal(calls, expected);
  }
});

test('what only the waiting loop needs waits with it: a call for its list inside the cell, a call per step in an `if` there', () => {
  const b = new Builder('rated');
  const row = b.uncollect(b.input('rows'));
  const cell = b.uncollect(row.el, { name: 'cell' });
  const weight = b.uncollect(b.call('loadWeights', [b.input('region')], { name: 'weights' }));
  const rate = b.call('loadRate', [b.input('region')], { name: 'rate' });
  const total = b.sum(b.collect(weight.flow, b.binary('*', weight.el, rate)), { name: 'total' });
  const program = b.finish({ result: b.collect(b.join(row.flow, cell.flow), b.binary('/', cell.el, total)) });
  let weights = 0, rates = 0;
  const more = { loadWeights: () => (weights++, [1, 3]), loadRate: () => (rates++, 2) };
  expect(
    program,
    `${ONCE}
function rated(rows, region) {
  const total = once(() => {
    const weights = loadWeights(region);
    let total = 0;
    if (weights.length > 0) {
      const rate = loadRate(region);
      for (const weight of weights) {
        total += weight * rate;
      }
    }
    return total;
  });
  const result = [];
  for (const row of rows) {
    for (const cell of row) {
      result.push(cell / total());
    }
  }
  return result;
}
`,
    { rows: [[8], [16]], region: 'eu' },
    more,
  );
  assert.deepEqual(compileDetails(program).eager, []);
  for (const [rows, expected] of [[[[]], 0], [[[8], [16, 24]], 1]] as [number[][], number][]) {
    weights = rates = 0;
    run(program, { rows, region: 'eu' }, more);
    assert.deepEqual([weights, rates], [expected, expected]);
  }
});

test('one waiting loop, two results: one cell hands back both', () => {
  const b = new Builder('pair');
  const row = b.uncollect(b.input('rows'));
  const cell = b.uncollect(row.el, { name: 'cell' });
  const weight = b.uncollect(b.input('weights'));
  const scaled = b.collect(weight.flow, b.call('scale', [weight.el], { name: 'size' }), { name: 'scaled' });
  const total = b.sum(scaled, { name: 'total' });
  const program = b.finish({ result: b.collect(b.join(row.flow, cell.flow), b.binary('/', b.binary('*', cell.el, b.field(scaled, 'length')), total)) });
  expect(
    program,
    `${ONCE}
function pair(rows, weights) {
  const fromWeights = once(() => {
    const scaled = [];
    let total = 0;
    for (const weight of weights) {
      const size = scale(weight);
      scaled.push(size);
      total += size;
    }
    return { scaled, total };
  });
  const result = [];
  for (const row of rows) {
    for (const cell of row) {
      result.push(cell * fromWeights().scaled.length / fromWeights().total);
    }
  }
  return result;
}
`,
    { rows: [[3], [6]], weights: [1, 2] },
    { scale: (w: number) => w * 10 },
  );
  assert.deepEqual(compileDetails(program).eager, []);
});

test('a cheap value that only reads a cell gets no cell of its own, unless the program named it', () => {
  const build = (name?: string) => {
    const b = new Builder('spread');
    const row = b.uncollect(b.input('rows'));
    const cell = b.uncollect(row.el, { name: 'cell' });
    const weight = b.uncollect(b.input('weights'));
    const total = b.sum(b.collect(weight.flow, b.call('weigh', [weight.el])), { name: 'total' });
    const half = b.binary('/', total, 2, name ? { name } : {});
    return b.finish({ result: b.collect(b.join(row.flow, cell.flow), b.binary('-', cell.el, half)) });
  };
  const cellOfTotal = `
  const total = once(() => {
    let total = 0;
    for (const weight of weights) {
      total += weigh(weight);
    }
    return total;
  });`;
  const inputs = { rows: [[3], [6]], weights: [1, 2] };
  // the total is already remembered: halving it again at each use costs nothing anyone can see
  expect(
    build(),
    `${ONCE}
function spread(rows, weights) {${cellOfTotal}
  const result = [];
  for (const row of rows) {
    for (const cell of row) {
      result.push(cell - total() / 2);
    }
  }
  return result;
}
`,
    inputs,
    { weigh: (w: number) => w * 2 },
  );
  expect(
    build('half'),
    `${ONCE}
function spread(rows, weights) {${cellOfTotal}
  const half = once(() => total() / 2);
  const result = [];
  for (const row of rows) {
    for (const cell of row) {
      result.push(cell - half());
    }
  }
  return result;
}
`,
    inputs,
    { weigh: (w: number) => w * 2 },
  );
});

test('a loop needed only by loops that take its own steps does not wait, however many they are', () => {
  const b = new Builder('same');
  const weights = b.input('weights');
  const first = b.uncollect(weights), second = b.uncollect(weights);
  const total = b.sum(weights, { name: 'total' });
  const program = b.finish({ shares: b.collect(first.flow, b.binary('/', first.el, total)), rest: b.collect(second.flow, b.binary('-', total, second.el)) });
  expect(
    program,
    `
function same(weights) {
  let total = 0;
  for (const weight of weights) {
    total += weight;
  }
  const shares = [];
  for (const weight2 of weights) {
    shares.push(weight2 / total);
  }
  const rest = [];
  for (const weight3 of weights) {
    rest.push(total - weight3);
  }
  return { shares, rest };
}
`,
    { weights: [1, 3] },
  );
  assert.deepEqual(compileDetails(program).eager, []);
});

test('what reads a list that waits in a block is written in that block too', () => {
  const b = new Builder('inside');
  const y = b.uncollect(b.input('ys'));
  const count = b.field(b.collect(y.flow, b.call('clean', [y.el]), { name: 'cleaned' }), 'length', { name: 'count' });
  const again = b.uncollect(b.input('ys'));
  const spread = b.sum(b.collect(again.flow, b.binary('/', again.el, count)), { name: 'spread' });
  const x = b.uncollect(b.input('xs'));
  expect(
    b.finish({ result: b.collect(x.flow, b.binary('+', b.binary('*', x.el, count), spread)) }),
    `
function inside(ys, xs) {
  const result = [];
  if (xs.length > 0) {
    const cleaned = [];
    for (const y of ys) {
      cleaned.push(clean(y));
    }
    const count = cleaned.length;
    let spread = 0;
    for (const y2 of ys) {
      spread += y2 / count;
    }
    for (const x of xs) {
      result.push(x * count + spread);
    }
  }
  return result;
}
`,
    { ys: [2, 4], xs: [1, 5] },
    { clean: (v: number) => v },
  );
});

test('one loop, two lists wanted for different reasons: each gets a loop of its own, and nothing is left to report', () => {
  const b = new Builder('apart');
  const row = b.uncollect(b.input('rows'));
  const cell = b.uncollect(row.el, { name: 'cell' });
  const weight = b.uncollect(b.input('weights'));
  const scaled = b.collect(weight.flow, b.call('scale', [weight.el]), { name: 'scaled' });
  const total = b.sum(b.collect(weight.flow, weight.el), { name: 'total' });
  const other = b.uncollect(b.input('others'));
  const program = b.finish({
    result: b.collect(b.join(row.flow, cell.flow), b.binary('/', cell.el, total)),
    more: b.collect(other.flow, b.binary('+', other.el, b.field(scaled, 'length'))),
  });
  // in one `for`, asking for the total would also scale every weight
  expect(
    program,
    `${ONCE}
function apart(rows, weights, others) {
  const total = once(() => {
    let total = 0;
    for (const weight of weights) {
      total += weight;
    }
    return total;
  });
  const result = [];
  for (const row of rows) {
    for (const cell of row) {
      result.push(cell / total());
    }
  }
  const more = [];
  if (others.length > 0) {
    const scaled = [];
    for (const weight of weights) {
      scaled.push(scale(weight));
    }
    const length = scaled.length;
    for (const other of others) {
      more.push(other + length);
    }
  }
  return { result, more };
}
`,
    { rows: [[1, 2], [3]], weights: [1, 2, 3], others: [10] },
    { scale: (weight: number) => weight * 10 },
  );
  assert.deepEqual(compileDetails(program).eager, []);
  for (const example of examples) assert.deepEqual(compileDetails(example.program).eager, [], example.program.name);
});

test('a sum of a list that no loop made gets a loop of its own to add it up', () => {
  const b = new Builder('average');
  const xs = b.input('xs');
  expect(
    b.finish({ result: b.binary('/', b.sum(xs, { name: 'total' }), b.field(xs, 'length')) }),
    `
function average(xs) {
  let total = 0;
  for (const x of xs) {
    total += x;
  }
  return total / xs.length;
}
`,
    { xs: [2, 4, 9] },
  );
});

test('a list and its sum, both wanted: one loop fills the list and keeps the total', () => {
  const b = new Builder('both');
  const price = b.uncollect(b.input('prices'));
  const withTax = b.collect(price.flow, b.binary('*', price.el, 1.5), { name: 'withTax' });
  expect(
    b.finish({ withTax, total: b.sum(withTax) }),
    `
function both(prices) {
  const withTax = [];
  let total = 0;
  for (const price of prices) {
    const t1 = price * 1.5;
    withTax.push(t1);
    total += t1;
  }
  return { withTax, total };
}
`,
    { prices: [2, 4] },
  );
});

test('a sum inside a flow: one total per step', () => {
  const b = new Builder('rowTotals');
  const row = b.uncollect(b.input('rows'));
  expect(
    b.finish({ result: b.collect(row.flow, b.sum(row.el)) }),
    `
function rowTotals(rows) {
  const result = [];
  for (const row of rows) {
    let total = 0;
    for (const item of row) {
      total += item;
    }
    result.push(total);
  }
  return result;
}
`,
    { rows: [[1, 2], [], [5]] },
  );
});

test('loops that were one loop go back into one `for`, also inside another loop; the total that may not be wanted stays apart', () => {
  // Per parcel: each item's name, and for a fragile item its weight against the parcel's total packing cost.
  // The shares read the total, so they went to a second loop; the total may not be wanted (no fragile item),
  // so it went to a third. The names and the shares are then two loops over the same items, both always
  // wanted, neither reading the other: one `for`.
  const b = new Builder('packing');
  const parcel = b.uncollect(b.input('parcels'));
  const item = b.uncollect(b.field(parcel.el, 'items'), { name: 'item' });
  const fragile = b.yesNo(b.field(item.el, 'fragile'));
  const total = b.sum(b.collect(item.flow, b.call('packingCost', [b.field(item.el, 'size')])), { name: 'total' });
  const share = b.merge([[fragile.yes, b.binary('/', b.field(item.el, 'weight'), total)], [fragile.no, 0]]);
  const names = b.collect(item.flow, b.field(item.el, 'name'), { name: 'names' });
  const shares = b.collect(item.flow, share, { name: 'shares' });
  const program = b.finish({ result: b.collect(parcel.flow, b.object({ names, shares })) });
  const calls: number[] = [];
  const packingCost = (size: number) => (calls.push(size), size * 2);
  expect(
    program,
    `${ONCE}
function packing(parcels) {
  const result = [];
  for (const parcel of parcels) {
    const items = parcel.items;
    const total = once(() => {
      let total = 0;
      for (const item of items) {
        total += packingCost(item.size);
      }
      return total;
    });
    const names = [];
    const shares = [];
    for (const item of items) {
      names.push(item.name);
      shares.push(item.fragile ? item.weight / total() : 0);
    }
    result.push({ names, shares });
  }
  return result;
}
`,
    { parcels: [{ items: [{ name: 'vase', fragile: true, weight: 3, size: 2 }, { name: 'book', fragile: false, weight: 1, size: 1 }] }, { items: [{ name: 'rope', fragile: false, weight: 2, size: 5 }] }] },
    { packingCost },
  );
  assert.deepEqual(compileDetails(program), { ...compileDetails(program), eager: [], twice: [] });
  assert.equal(lower(program).rejoined, 1);
  // the second parcel has nothing fragile: its packing costs are never looked up
  assert.ok(!calls.includes(5), `${calls}`);
});

test('two loops the program wrote over one list stay two loops', () => {
  // Putting loops together is only for loops the compiler split. Two uncollects are two flows in the diagram.
  const b = new Builder('twoWalks');
  const x = b.uncollect(b.input('xs'));
  const y = b.uncollect(b.input('xs'), { name: 'y' });
  const program = b.finish({ labels: b.collect(x.flow, b.call('label', [x.el])), sizes: b.collect(y.flow, b.call('size', [y.el])) });
  expect(
    program,
    `
function twoWalks(xs) {
  const labels = [];
  for (const x of xs) {
    labels.push(label(x));
  }
  const sizes = [];
  for (const y of xs) {
    sizes.push(size(y));
  }
  return { labels, sizes };
}
`,
    { xs: [1, 2] },
    { label: (n: number) => `#${n}`, size: (n: number) => n * 3 },
  );
  assert.equal(lower(program).rejoined, 0);
});

test('a loop does not wait for another loop over the same list: with no entries it does nothing anyway', () => {
  // The labels are only needed by the second loop. Both loops walk `xs`, so an `if (xs.length > 0)`
  // around the first would guard nothing. The `join` is a call, though, and does wait.
  const b = new Builder('ranked');
  const x = b.uncollect(b.input('xs'));
  const labels = b.collect(x.flow, b.call('label', [x.el]), { name: 'labels' });
  const y = b.uncollect(b.input('xs'), { name: 'y' });
  const program = b.finish({ result: b.collect(y.flow, b.object({ y: y.el, all: b.method(labels, 'join', ['+'], { name: 'all' }) })) });
  expect(
    program,
    `
function ranked(xs) {
  const labels = [];
  for (const x of xs) {
    labels.push(label(x));
  }
  const result = [];
  if (xs.length > 0) {
    const all = labels.join('+');
    for (const y of xs) {
      result.push({ y, all });
    }
  }
  return result;
}
`,
    { xs: [1, 2] },
    { label: (n: number) => `#${n}` },
  );
  assert.deepEqual(compileDetails(program).eager, []);
});

test('a list filled from inside an inner loop, wanted in one case only, does not ride along in the other case', () => {
  // The names of a boxed order's items; for any other order, the parts of its items.
  // Both lists are made by the loop over the items; the parts are yielded from a loop inside it.
  const b = new Builder('packing');
  const order = b.uncollect(b.input('orders'), { name: 'order' });
  const item = b.uncollect(b.field(order.el, 'items'), { name: 'item' });
  const names = b.collect(item.flow, b.field(item.el, 'name'));
  const part = b.uncollect(b.call('partsOf', [item.el]), { name: 'part' });
  const parts = b.collect(b.join(item.flow, part.flow), part.el);
  const boxed = b.yesNo(b.field(order.el, 'boxed'));
  const program = b.finish({ lists: b.collect(order.flow, b.merge([[boxed.yes, names], [boxed.no, parts]])) });
  let calls = 0;
  const partsOf = (item: { name: string }) => (calls++, [`${item.name} top`, `${item.name} base`]);
  const orders = [{ boxed: true, items: [{ name: 'lamp' }, { name: 'desk' }] }, { boxed: false, items: [{ name: 'stool' }] }];
  expect(
    program,
    `
function packing(orders) {
  const lists = [];
  for (const order of orders) {
    const items = order.items;
    let t1;
    if (order.boxed) {
      const list = [];
      for (const item of items) {
        list.push(item.name);
      }
      t1 = list;
    } else {
      const list2 = [];
      for (const item of items) {
        for (const part of partsOf(item)) {
          list2.push(part);
        }
      }
      t1 = list2;
    }
    lists.push(t1);
  }
  return lists;
}
`,
    { orders },
    { partsOf },
  );
  calls = 0;
  assert.deepEqual(run(program, { orders }, { partsOf }), [['lamp', 'desk'], ['stool top', 'stool base']]);
  assert.equal(calls, 1);
  assert.deepEqual(compileDetails(program).eager, []);
});

test('names never clash with inputs, called functions, or each other', () => {
  const b = new Builder('names');
  const item = b.input('item');
  const x = b.uncollect(b.input('data')); // would be `item`
  const y = b.uncollect(b.input('more')); // would be `item` too
  const sum = b.sum(b.collect(x.flow, b.binary('+', x.el, item)), { name: 'sum' });
  expect(b.finish({ result: b.collect(y.flow, b.binary('+', y.el, sum)) }), `
function names(item, data, more) {
  const result = [];
  if (more.length > 0) {
    let sum = 0;
    for (const item2 of data) {
      sum += item2 + item;
    }
    for (const item3 of more) {
      result.push(item3 + sum);
    }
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
