// Case splits: what the examples do not cover. Each test fixes the
// JavaScript exactly, checks it against the interpreter, and where it
// matters counts how often a costly call ran.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Builder, compile, compileDetails, interpret, interpretIL, lower, toIL, type Program } from '../src/index.js';
import { run } from '../src/run.js';

/** Costly functions that note each call. */
function counted() {
  const calls: string[] = [];
  const note = <T>(name: string, result: (x: any) => T) => (x: any) => (calls.push(name), result(x));
  return { calls, externs: { fetchFee: note('fetchFee', () => 7), loadRate: note('loadRate', () => 2), measure: note('measure', (x) => x.length) } };
}

/** Compiled code must be exactly `js`, and on each sample must give what the interpreter gives, making exactly the calls in `calls`. */
function expect(program: Program, js: string, samples: Array<[inputs: Record<string, any>, calls: string[]]>) {
  assert.equal(compile(program).replace(/^(function (once|unknownCase)[\s\S]*?\n}\n\n)+/, '').trim(), js.trim());
  for (const [inputs, calls] of samples) {
    const meaning = interpret(program, inputs, counted().externs);
    const ran = counted();
    assert.deepEqual(run(program, inputs, ran.externs), program.outputs.length === 1 ? meaning[program.outputs[0].name] : meaning);
    assert.deepEqual(ran.calls, calls);
    // the intermediate language, before and after any second loop, means the same
    assert.deepEqual(interpretIL(toIL(program), inputs, counted().externs), meaning);
    assert.deepEqual(interpretIL(lower(program).fn, inputs, counted().externs), meaning);
  }
}

test('a costly value for one case, used once, is written inside the choice', () => {
  const b = new Builder('rush');
  const order = b.input('order');
  const rush = b.yesNo(b.field(order, 'rush'));
  expect(
    b.finish({ fee: b.merge([[rush.yes, b.call('fetchFee', [b.field(order, 'id')])], [rush.no, 0]]) }),
    `
function rush(order) {
  return order.rush ? fetchFee(order.id) : 0;
}
`,
    [
      [{ order: { rush: true, id: 1 } }, ['fetchFee']],
      [{ order: { rush: false } }, []],
    ],
  );
});

test('a costly value every case needs is needed whenever the choice is: worked out first, once', () => {
  const b = new Builder('both');
  const order = b.input('order');
  const rush = b.yesNo(b.field(order, 'rush'));
  const rate = b.call('loadRate', [b.field(order, 'region')], { name: 'rate' });
  expect(
    b.finish({ cost: b.merge([[rush.yes, b.binary('*', rate, 2)], [rush.no, b.binary('+', rate, 1)]]) }),
    `
function both(order) {
  const rate = loadRate(order.region);
  return order.rush ? rate * 2 : rate + 1;
}
`,
    [
      [{ order: { rush: true } }, ['loadRate']],
      [{ order: { rush: false } }, ['loadRate']],
    ],
  );
});

test('what is read from a case\'s value stays in that case, however deep it is used', () => {
  // `shape.centre.x` is read outside the inner loop, but must not be read for a dot: a dot has no centre.
  const b = new Builder('reach');
  const shape = b.uncollect(b.input('shapes'));
  const kind = b.tagged(shape.el, 'kind', ['ring', 'dot']);
  const x = b.field(b.field(kind.ring.value, 'centre'), 'x');
  const point = b.uncollect(b.field(kind.ring.value, 'points'), { name: 'point' });
  const offsets = b.collect(point.flow, b.binary('-', point.el, x), { name: 'offsets' });
  expect(
    b.finish({ result: b.collect(shape.flow, b.merge([[kind.ring.case, offsets], [kind.dot.case, b.lit([])]])) }),
    `
function reach(shapes) {
  const result = [];
  for (const shape of shapes) {
    let t1;
    if (shape.kind === 'ring') {
      const x = shape.centre.x;
      const offsets = [];
      for (const point of shape.points) {
        offsets.push(point - x);
      }
      t1 = offsets;
    } else if (shape.kind === 'dot') {
      t1 = [];
    } else {
      throw new Error(\`unknown kind: \${shape.kind}\`);
    }
    result.push(t1);
  }
  return result;
}
`,
    [[{ shapes: [{ kind: 'dot' }, { kind: 'ring', centre: { x: 10 }, points: [11, 13] }] }, []]],
  );
});

test('two merges where one needs the other cannot share an `if`: each is an expression', () => {
  const b = new Builder('chained');
  const order = b.input('order');
  const rush = b.yesNo(b.field(order, 'rush'));
  const fee = b.merge([[rush.yes, b.call('fetchFee', [b.field(order, 'id')])], [rush.no, 0]], { name: 'fee' });
  const total = b.merge([[rush.yes, b.binary('+', fee, 10)], [rush.no, b.field(order, 'price')]], { name: 'total' });
  expect(
    b.finish({ fee, total }),
    `
function chained(order) {
  const rush = order.rush;
  const fee = rush ? fetchFee(order.id) : 0;
  const total = rush ? fee + 10 : order.price;
  return { fee, total };
}
`,
    [
      [{ order: { rush: true, id: 1, price: 3 } }, ['fetchFee']],
      [{ order: { rush: false, price: 3 } }, []],
    ],
  );
});

test('a split inside a loop, on a value from outside it: a costly value one case needs waits in a cell', () => {
  // no `if` before the loop can say "some price will be a member's": the loop may be empty, and the member flag may be off
  const b = new Builder('members');
  const price = b.uncollect(b.input('prices'));
  const rate = b.call('loadRate', [b.input('region')], { name: 'rate' });
  const member = b.yesNo(b.input('member'), { within: price.flow });
  expect(
    b.finish({ result: b.collect(price.flow, b.merge([[member.yes, b.binary('*', price.el, rate)], [member.no, price.el]])) }),
    `
function members(prices, region, member) {
  const rate = once(() => loadRate(region));
  const result = [];
  for (const price of prices) {
    result.push(member ? price * rate() : price);
  }
  return result;
}
`,
    [
      [{ prices: [1, 2], member: true, region: 'x' }, ['loadRate']],
      [{ prices: [1, 2], member: false, region: 'x' }, []],
      [{ prices: [], member: true, region: 'x' }, []],
    ],
  );
});

test('a merged value a second loop needs is saved like any other', () => {
  const b = new Builder('shares');
  const shape = b.uncollect(b.input('shapes'));
  const kind = b.tagged(shape.el, 'kind', ['ring', 'dot']);
  const size = b.merge([[kind.ring.case, b.call('measure', [b.field(kind.ring.value, 'points')])], [kind.dot.case, 1]], { name: 'size' });
  const total = b.sum(b.collect(shape.flow, size, { name: 'sizes' }), { name: 'total' });
  const program = b.finish({ result: b.collect(shape.flow, b.binary('/', size, total)) });
  expect(
    program,
    `
function shares(shapes) {
  const sizes = [];
  let total = 0;
  for (const shape of shapes) {
    let size;
    if (shape.kind === 'ring') {
      size = measure(shape.points);
    } else if (shape.kind === 'dot') {
      size = 1;
    } else {
      throw new Error(\`unknown kind: \${shape.kind}\`);
    }
    sizes.push(size);
    total += size;
  }
  const result = [];
  for (const size of sizes) {
    result.push(size / total);
  }
  return result;
}
`,
    [[{ shapes: [{ kind: 'dot' }, { kind: 'ring', points: [1, 2, 3] }] }, ['measure']]],
  );
  assert.deepEqual(compileDetails(program).twice, []);
});

test('a value from inside a case that a second loop needs too is saved with its case, in a record that says which case', () => {
  const b = new Builder('shares');
  const shape = b.uncollect(b.input('shapes'));
  const kind = b.tagged(shape.el, 'kind', ['ring', 'dot']);
  const length = b.call('measure', [b.field(kind.ring.value, 'points')], { name: 'length' });
  const size = b.merge([[kind.ring.case, length], [kind.dot.case, 1]], { name: 'size' });
  const total = b.sum(b.collect(shape.flow, size, { name: 'sizes' }), { name: 'total' });
  const program = b.finish({ result: b.collect(shape.flow, b.merge([[kind.ring.case, b.binary('/', length, total)], [kind.dot.case, 0]], { name: 'share' })) });
  // The second loop tells the case from the saved record, and needs no check of its tag: the first loop made it.
  expect(
    program,
    `
function shares(shapes) {
  let total = 0;
  const savedShapes = [];
  for (const shape of shapes) {
    let size;
    let savedShape;
    if (shape.kind === 'ring') {
      const length = measure(shape.points);
      size = length;
      savedShape = { kind: 'ring', length };
    } else if (shape.kind === 'dot') {
      size = 1;
      savedShape = { kind: 'dot' };
    } else {
      throw new Error(\`unknown kind: \${shape.kind}\`);
    }
    total += size;
    savedShapes.push(savedShape);
  }
  const result = [];
  for (const savedShape of savedShapes) {
    result.push(savedShape.kind === 'ring' ? savedShape.length / total : 0);
  }
  return result;
}
`,
    [
      [{ shapes: [{ kind: 'dot' }, { kind: 'ring', points: [1, 2, 3] }] }, ['measure']], // once: it used to be twice
      [{ shapes: [{ kind: 'dot' }] }, []],
      [{ shapes: [] }, []],
    ],
  );
  assert.deepEqual(compileDetails(program).twice, []);
  assert.match(lower(program).text, /yield savedShapes: savedShape/);
});

test('the same for a yes/no split: the record holds the value that was tested', () => {
  const b = new Builder('rushShares');
  const order = b.uncollect(b.input('orders'));
  const rush = b.yesNo(b.field(order.el, 'rush'));
  const fee = b.call('fetchFee', [b.field(order.el, 'id')], { name: 'fee' });
  const cost = b.merge([[rush.yes, b.binary('+', b.field(order.el, 'price'), fee)], [rush.no, b.field(order.el, 'price')]], { name: 'cost' });
  const total = b.sum(b.collect(order.flow, cost, { name: 'costs' }), { name: 'total' });
  const program = b.finish({ result: b.collect(order.flow, b.merge([[rush.yes, b.binary('/', fee, total)], [rush.no, 0]], { name: 'share' })) });
  expect(
    program,
    `
function rushShares(orders) {
  let total = 0;
  const savedOrders = [];
  for (const order of orders) {
    const rush = order.rush;
    let cost;
    let savedOrder;
    if (rush) {
      const fee = fetchFee(order.id);
      cost = order.price + fee;
      savedOrder = { rush, fee };
    } else {
      cost = order.price;
      savedOrder = { rush };
    }
    total += cost;
    savedOrders.push(savedOrder);
  }
  const result = [];
  for (const savedOrder of savedOrders) {
    result.push(savedOrder.rush ? savedOrder.fee / total : 0);
  }
  return result;
}
`,
    [[{ orders: [{ rush: true, id: 1, price: 3 }, { rush: false, price: 4 }, { rush: true, id: 2, price: 0 }] }, ['fetchFee', 'fetchFee']]],
  );
  assert.deepEqual(compileDetails(program).twice, []);
});

test('a loop inside a case: the list it saves is one of the values its case saves', () => {
  const b = new Builder('strokes');
  const mark = b.uncollect(b.input('marks'));
  const kind = b.tagged(mark.el, 'kind', ['path', 'dot']);
  const segment = b.uncollect(b.field(kind.path.value, 'segments'), { within: kind.path.case, name: 'segment' });
  const length = b.call('measure', [segment.el], { name: 'length' });
  const pathLength = b.sum(b.collect(segment.flow, length, { name: 'lengths' }), { name: 'pathLength' });
  const size = b.merge([[kind.path.case, pathLength], [kind.dot.case, 1]], { name: 'size' });
  const total = b.sum(b.collect(mark.flow, size, { name: 'sizes' }), { name: 'total' });
  const parts = b.collect(segment.flow, b.binary('/', length, total), { name: 'parts' });
  const program = b.finish({ result: b.collect(mark.flow, b.merge([[kind.path.case, parts], [kind.dot.case, b.lit([])]], { name: 'out' })) });
  expect(
    program,
    `
function strokes(marks) {
  let total = 0;
  const savedMarks = [];
  for (const mark of marks) {
    let size;
    let savedMark;
    if (mark.kind === 'path') {
      const lengths = [];
      let pathLength = 0;
      for (const segment of mark.segments) {
        const length = measure(segment);
        lengths.push(length);
        pathLength += length;
      }
      size = pathLength;
      savedMark = { kind: 'path', lengths };
    } else if (mark.kind === 'dot') {
      size = 1;
      savedMark = { kind: 'dot' };
    } else {
      throw new Error(\`unknown kind: \${mark.kind}\`);
    }
    total += size;
    savedMarks.push(savedMark);
  }
  const result = [];
  for (const savedMark of savedMarks) {
    let out;
    if (savedMark.kind === 'path') {
      const parts = [];
      for (const length of savedMark.lengths) {
        parts.push(length / total);
      }
      out = parts;
    } else {
      out = [];
    }
    result.push(out);
  }
  return result;
}
`,
    [[{ marks: [{ kind: 'path', segments: [[1, 2], [3]] }, { kind: 'dot' }] }, ['measure', 'measure']]],
  );
  assert.deepEqual(compileDetails(program).twice, []);
});

test('a split inside a split: the inner record is one of the values the outer case saves', () => {
  const b = new Builder('filledShares');
  const shape = b.uncollect(b.input('shapes'));
  const kind = b.tagged(shape.el, 'kind', ['ring', 'dot']);
  const filled = b.yesNo(b.field(kind.ring.value, 'filled'));
  const area = b.call('measure', [b.field(kind.ring.value, 'points')], { name: 'area' });
  const inner = b.merge([[filled.yes, area], [filled.no, 0]], { name: 'inner' });
  const size = b.merge([[kind.ring.case, inner], [kind.dot.case, 1]], { name: 'size' });
  const total = b.sum(b.collect(shape.flow, size, { name: 'sizes' }), { name: 'total' });
  const innerShare = b.merge([[filled.yes, b.binary('/', area, total)], [filled.no, 0]]);
  const program = b.finish({ result: b.collect(shape.flow, b.merge([[kind.ring.case, innerShare], [kind.dot.case, 0]], { name: 'share' })) });
  expect(
    program,
    `
function filledShares(shapes) {
  let total = 0;
  const savedShapes = [];
  for (const shape of shapes) {
    let size;
    let savedShape;
    if (shape.kind === 'ring') {
      const filled = shape.filled;
      let inner;
      let savedFilled;
      if (filled) {
        const area = measure(shape.points);
        inner = area;
        savedFilled = { filled, area };
      } else {
        inner = 0;
        savedFilled = { filled };
      }
      size = inner;
      savedShape = { kind: 'ring', savedFilled };
    } else if (shape.kind === 'dot') {
      size = 1;
      savedShape = { kind: 'dot' };
    } else {
      throw new Error(\`unknown kind: \${shape.kind}\`);
    }
    total += size;
    savedShapes.push(savedShape);
  }
  const result = [];
  for (const savedShape of savedShapes) {
    let share;
    if (savedShape.kind === 'ring') {
      const savedFilled = savedShape.savedFilled;
      share = savedFilled.filled ? savedFilled.area / total : 0;
    } else {
      share = 0;
    }
    result.push(share);
  }
  return result;
}
`,
    [[{ shapes: [{ kind: 'ring', filled: true, points: [1, 2, 3] }, { kind: 'dot' }, { kind: 'ring', filled: false }] }, ['measure']]],
  );
  assert.deepEqual(compileDetails(program).twice, []);
});

test('a value the second loop needs on every step is saved as it is, though the first loop needed it in one case only', () => {
  // The first loop needs the fee for rush orders only; the second needs every order's. The second loop runs
  // whenever the first does, so every fee is sure to be asked for: the first loop works each out and saves it.
  const b = new Builder('outside');
  const order = b.uncollect(b.input('orders'));
  const rush = b.yesNo(b.field(order.el, 'rush'));
  const fee = b.call('fetchFee', [b.field(order.el, 'id')], { name: 'fee' });
  const cost = b.merge([[rush.yes, b.binary('+', b.field(order.el, 'price'), fee)], [rush.no, b.field(order.el, 'price')]], { name: 'cost' });
  const total = b.sum(b.collect(order.flow, cost, { name: 'costs' }), { name: 'total' });
  const program = b.finish({ result: b.collect(order.flow, b.binary('/', fee, total)) });
  expect(
    program,
    `
function outside(orders) {
  let total = 0;
  const fees = [];
  for (const order of orders) {
    const fee = fetchFee(order.id);
    const cost = order.rush ? order.price + fee : order.price;
    total += cost;
    fees.push(fee);
  }
  const result = [];
  for (const fee of fees) {
    result.push(fee / total);
  }
  return result;
}
`,
    [
      [{ orders: [{ rush: true, id: 1, price: 3 }, { rush: false, id: 2, price: 4 }] }, ['fetchFee', 'fetchFee']],
      [{ orders: [] }, []],
    ],
  );
  assert.deepEqual(compileDetails(program), { ...compileDetails(program), eager: [], twice: [] });
  assert.doesNotMatch(lower(program).text, /hold|ask/);
});

test('a value neither loop is sure to need is held: saved without being worked out, and worked out once by whichever asks first', () => {
  // The first loop needs the fee for rush orders, the second for gifts. Nothing says any one order's fee will
  // be wanted at all, so the step saves it without working it out: a cell. Both loops ask the same cell.
  const b = new Builder('giftShares');
  const order = b.uncollect(b.input('orders'));
  const rush = b.yesNo(b.field(order.el, 'rush'));
  const gift = b.yesNo(b.field(order.el, 'gift'));
  const fee = b.call('fetchFee', [b.field(order.el, 'id')], { name: 'fee' });
  const cost = b.merge([[rush.yes, b.binary('+', b.field(order.el, 'price'), fee)], [rush.no, b.field(order.el, 'price')]], { name: 'cost' });
  const total = b.sum(b.collect(order.flow, cost, { name: 'costs' }), { name: 'total' });
  const share = b.binary('/', b.merge([[gift.yes, fee], [gift.no, b.field(order.el, 'price')]]), total);
  const program = b.finish({ result: b.collect(order.flow, share) });
  expect(
    program,
    `
function giftShares(orders) {
  let total = 0;
  const savedOrders = [];
  for (const order of orders) {
    const fee = once(() => fetchFee(order.id));
    const cost = order.rush ? order.price + fee() : order.price;
    total += cost;
    savedOrders.push({ order, fee });
  }
  const result = [];
  for (const { order, fee } of savedOrders) {
    result.push((order.gift ? fee() : order.price) / total);
  }
  return result;
}
`,
    [
      // rush and a gift: asked twice, fetched once. Rush only, a gift only: once each. Neither: never.
      [{ orders: [{ rush: true, gift: true, id: 1, price: 3 }, { rush: true, gift: false, id: 2, price: 4 }, { rush: false, gift: true, id: 3, price: 5 }, { rush: false, gift: false, id: 4, price: 6 }] }, ['fetchFee', 'fetchFee', 'fetchFee']],
      [{ orders: [] }, []],
    ],
  );
  assert.deepEqual(compileDetails(program), { ...compileDetails(program), eager: [], twice: [] });
  assert.match(lower(program).text, /yield savedOrders: \{ order, fee: hold\(fee\) \}\n {2}result <- loop \{ order, fee \} in savedOrders:\n {6}yield result: choose\(order\.gift, yes: ask\(fee\), no: order\.price\) \/ total/);
});

test('a value needed in two cases of three is held too', () => {
  const b = new Builder('twoOfThree');
  const parcel = b.uncollect(b.input('parcels'));
  const kind = b.tagged(parcel.el, 'kind', ['courier', 'post', 'pickup']);
  const fee = b.call('fetchFee', [b.field(parcel.el, 'id')], { name: 'fee' });
  const cost = b.merge([[kind.courier.case, fee], [kind.post.case, b.binary('+', fee, 1)], [kind.pickup.case, 0]], { name: 'cost' });
  const total = b.sum(b.collect(parcel.flow, cost, { name: 'costs' }), { name: 'total' });
  const share = b.merge([[kind.courier.case, b.binary('/', fee, total)], [kind.post.case, b.binary('/', b.binary('+', fee, 1), total)], [kind.pickup.case, 0]]);
  const program = b.finish({ result: b.collect(parcel.flow, share) });
  expect(
    program,
    `
function twoOfThree(parcels) {
  let total = 0;
  const savedParcels = [];
  for (const parcel of parcels) {
    const fee = once(() => fetchFee(parcel.id));
    let cost;
    if (parcel.kind === 'courier') {
      cost = fee();
    } else if (parcel.kind === 'post') {
      cost = fee() + 1;
    } else if (parcel.kind === 'pickup') {
      cost = 0;
    } else {
      throw new Error(\`unknown kind: \${parcel.kind}\`);
    }
    total += cost;
    savedParcels.push({ parcel, fee });
  }
  const result = [];
  for (const { parcel, fee } of savedParcels) {
    let t1;
    if (parcel.kind === 'courier') {
      t1 = fee() / total;
    } else if (parcel.kind === 'post') {
      t1 = (fee() + 1) / total;
    } else if (parcel.kind === 'pickup') {
      t1 = 0;
    } else {
      throw new Error(\`unknown kind: \${parcel.kind}\`);
    }
    result.push(t1);
  }
  return result;
}
`,
    [
      [{ parcels: [{ kind: 'courier', id: 1 }, { kind: 'pickup' }, { kind: 'post', id: 2 }] }, ['fetchFee', 'fetchFee']],
      [{ parcels: [{ kind: 'pickup' }] }, []],
    ],
  );
  assert.deepEqual(compileDetails(program).twice, []);
});

test('a value outside an inner loop, needed only in a case inside it, is held with the outer step', () => {
  const b = new Builder('taxShares');
  const order = b.uncollect(b.input('orders'));
  const item = b.uncollect(b.field(order.el, 'items'), { name: 'item' });
  const rate = b.call('loadRate', [b.field(order.el, 'region')], { name: 'rate' });
  const taxed = b.yesNo(b.field(item.el, 'taxed'));
  const cost = b.merge([[taxed.yes, b.binary('*', b.field(item.el, 'price'), rate)], [taxed.no, b.field(item.el, 'price')]], { name: 'cost' });
  const total = b.sum(b.collect(b.join(order.flow, item.flow), cost, { name: 'all' }), { name: 'total' });
  const share = b.merge([[taxed.yes, b.binary('/', rate, total)], [taxed.no, 0]]);
  const program = b.finish({ result: b.collect(order.flow, b.collect(item.flow, share, { name: 'shares' })) });
  expect(
    program,
    `
function taxShares(orders) {
  const savedOrders = [];
  const savedOrders2 = [];
  for (const order of orders) {
    const rate = once(() => loadRate(order.region));
    const items = order.items;
    const taxeds = [];
    for (const item of items) {
      taxeds.push(item.taxed);
    }
    savedOrders.push({ rate, taxeds });
    savedOrders2.push({ rate, items });
  }
  const total = once(() => {
    let total = 0;
    for (const { rate, items } of savedOrders2) {
      for (const item of items) {
        total += item.taxed ? item.price * rate() : item.price;
      }
    }
    return total;
  });
  const result = [];
  for (const { rate, taxeds } of savedOrders) {
    const shares = [];
    for (const taxed of taxeds) {
      shares.push(taxed ? rate() / total() : 0);
    }
    result.push(shares);
  }
  return result;
}
`,
    [
      [{ orders: [{ region: 'n', items: [{ taxed: true, price: 2 }, { taxed: true, price: 1 }] }, { region: 's', items: [{ taxed: false, price: 3 }] }, { region: 'e', items: [] }] }, ['loadRate']],
    ],
  );
  assert.deepEqual(compileDetails(program).twice, []);
});

test('a costly value read in both branches of a choice in a loop is needed on every step: it waits in the loop\'s `if`, not in a cell', () => {
  const b = new Builder('labels');
  const rate = b.call('loadRate', [b.input('region')], { name: 'rate' });
  const item = b.uncollect(b.input('items'));
  const taxed = b.yesNo(b.field(item.el, 'taxed'));
  const price = b.merge([[taxed.yes, b.binary('*', b.field(item.el, 'price'), rate)], [taxed.no, b.binary('+', b.field(item.el, 'price'), rate)]]);
  expect(
    b.finish({ result: b.collect(item.flow, price) }),
    `
function labels(region, items) {
  const result = [];
  if (items.length > 0) {
    const rate = loadRate(region);
    for (const item of items) {
      result.push(item.taxed ? item.price * rate : item.price + rate);
    }
  }
  return result;
}
`,
    [
      [{ region: 'eu', items: [{ taxed: true, price: 2 }, { taxed: false, price: 3 }] }, ['loadRate']],
      [{ region: 'eu', items: [] }, []],
    ],
  );
});

test('read on every step and once more inside a branch: the same', () => {
  const b = new Builder('labels');
  const rate = b.call('loadRate', [b.input('region')], { name: 'rate' });
  const item = b.uncollect(b.input('items'));
  const taxed = b.yesNo(b.field(item.el, 'taxed'));
  const price = b.binary('+', rate, b.merge([[taxed.yes, b.binary('*', b.field(item.el, 'price'), rate)], [taxed.no, 0]]));
  expect(
    b.finish({ result: b.collect(item.flow, price) }),
    `
function labels(region, items) {
  const result = [];
  if (items.length > 0) {
    const rate = loadRate(region);
    for (const item of items) {
      result.push(rate + (item.taxed ? item.price * rate : 0));
    }
  }
  return result;
}
`,
    [
      [{ region: 'eu', items: [{ taxed: false, price: 3 }] }, ['loadRate']],
      [{ region: 'eu', items: [] }, []],
    ],
  );
});

test('read in one branch only: no step is sure to need it, so it is a cell', () => {
  const b = new Builder('labels');
  const rate = b.call('loadRate', [b.input('region')], { name: 'rate' });
  const item = b.uncollect(b.input('items'));
  const taxed = b.yesNo(b.field(item.el, 'taxed'));
  const price = b.merge([[taxed.yes, b.binary('*', b.field(item.el, 'price'), rate)], [taxed.no, b.field(item.el, 'price')]]);
  expect(
    b.finish({ result: b.collect(item.flow, price) }),
    `
function labels(region, items) {
  const rate = once(() => loadRate(region));
  const result = [];
  for (const item of items) {
    result.push(item.taxed ? item.price * rate() : item.price);
  }
  return result;
}
`,
    [
      [{ region: 'eu', items: [{ taxed: true, price: 2 }, { taxed: true, price: 3 }] }, ['loadRate']],
      [{ region: 'eu', items: [{ taxed: false, price: 3 }] }, []],
    ],
  );
});

test('a total read in both branches of a choice in the second loop is needed whenever that loop takes a step; read in one branch only, it gets a loop of its own', () => {
  const b = new Builder('giftShares');
  const order = b.uncollect(b.input('orders'));
  const rush = b.yesNo(b.field(order.el, 'rush'));
  const gift = b.yesNo(b.field(order.el, 'gift'));
  const fee = b.call('fetchFee', [b.field(order.el, 'id')], { name: 'fee' });
  const cost = b.merge([[rush.yes, b.binary('+', b.field(order.el, 'price'), fee)], [rush.no, b.field(order.el, 'price')]], { name: 'cost' });
  const total = b.sum(b.collect(order.flow, cost, { name: 'costs' }), { name: 'total' });
  const both = b.finish({ result: b.collect(order.flow, b.merge([[gift.yes, b.binary('/', fee, total)], [gift.no, b.binary('/', b.field(order.el, 'price'), total)]])) });
  assert.deepEqual(compileDetails(both).eager, []);
  assert.match(compile(both), /result\.push\(order\.gift \? fee\(\) \/ total : order\.price \/ total\);/);

  // Read for gifts only, the total may not be wanted (no gifts). Riding along in the first loop it would be added up all the
  // same, and every rush order's fee fetched for it. So it gets a loop of its own, which waits to be asked; the first loop
  // only saves each order with its fee held.
  const c = new Builder('giftShares');
  const order2 = c.uncollect(c.input('orders'));
  const rush2 = c.yesNo(c.field(order2.el, 'rush'));
  const gift2 = c.yesNo(c.field(order2.el, 'gift'));
  const fee2 = c.call('fetchFee', [c.field(order2.el, 'id')], { name: 'fee' });
  const cost2 = c.merge([[rush2.yes, c.binary('+', c.field(order2.el, 'price'), fee2)], [rush2.no, c.field(order2.el, 'price')]], { name: 'cost' });
  const total2 = c.sum(c.collect(order2.flow, cost2, { name: 'costs' }), { name: 'total' });
  const one = c.finish({ result: c.collect(order2.flow, c.merge([[gift2.yes, c.binary('/', fee2, total2)], [gift2.no, 0]])) });
  assert.deepEqual(compileDetails(one).eager, []);
  const source = compile(one);
  assert.equal(
    source.slice(source.indexOf('function giftShares')),
    `function giftShares(orders) {
  const savedOrders = [];
  for (const order of orders) {
    const fee = once(() => fetchFee(order.id));
    savedOrders.push({ order, fee });
  }
  const total = once(() => {
    let total = 0;
    for (const { order, fee } of savedOrders) {
      total += order.rush ? order.price + fee() : order.price;
    }
    return total;
  });
  const result = [];
  for (const { order, fee } of savedOrders) {
    result.push(order.gift ? fee() / total() : 0);
  }
  return result;
}
`,
  );
  // no gifts: no fee is fetched, rush or not
  const calls: string[] = [];
  const fetchFee = (id: number) => (calls.push('fetchFee'), id);
  const run = new Function('fetchFee', `${source}; return giftShares;`)(fetchFee);
  assert.deepEqual(run([{ rush: true, gift: false, id: 1, price: 3 }, { rush: false, gift: false, id: 2, price: 4 }]), [0, 0]);
  assert.deepEqual(calls, []);
  assert.deepEqual(run([{ rush: true, gift: true, id: 2, price: 3 }, { rush: true, gift: false, id: 5, price: 4 }]), [2 / 14, 0]);
  assert.deepEqual(calls, ['fetchFee', 'fetchFee']);
});

test('a split inside a case', () => {
  const b = new Builder('nested');
  const shape = b.input('shape');
  const kind = b.tagged(shape, 'kind', ['ring', 'dot']);
  const filled = b.yesNo(b.field(kind.ring.value, 'filled'));
  const inner = b.merge([[filled.yes, b.call('measure', [b.field(kind.ring.value, 'points')])], [filled.no, 0]]);
  expect(
    b.finish({ out: b.merge([[kind.ring.case, inner], [kind.dot.case, 1]]) }),
    `
function nested(shape) {
  let out;
  if (shape.kind === 'ring') {
    out = shape.filled ? measure(shape.points) : 0;
  } else if (shape.kind === 'dot') {
    out = 1;
  } else {
    throw new Error(\`unknown kind: \${shape.kind}\`);
  }
  return out;
}
`,
    [
      [{ shape: { kind: 'dot' } }, []],
      [{ shape: { kind: 'ring', filled: true, points: [1, 2] } }, ['measure']],
      [{ shape: { kind: 'ring', filled: false } }, []],
    ],
  );
});

test('a list opened within a case: its loop is in that case\'s block', () => {
  const b = new Builder('scaled');
  const shape = b.input('shape');
  const kind = b.tagged(shape, 'kind', ['ring', 'dot']);
  const scale = b.uncollect(b.input('scales'), { within: kind.ring.case });
  const radii = b.collect(scale.flow, b.binary('*', scale.el, b.field(b.field(kind.ring.value, 'size'), 'radius')), { name: 'radii' });
  expect(
    b.finish({ out: b.merge([[kind.ring.case, radii], [kind.dot.case, b.lit([])]]) }),
    `
function scaled(shape, scales) {
  let out;
  if (shape.kind === 'ring') {
    const radius = shape.size.radius;
    const radii = [];
    for (const scale of scales) {
      radii.push(scale * radius);
    }
    out = radii;
  } else if (shape.kind === 'dot') {
    out = [];
  } else {
    throw new Error(\`unknown kind: \${shape.kind}\`);
  }
  return out;
}
`,
    [
      [{ shape: { kind: 'dot' }, scales: [1, 2] }, []],
      [{ shape: { kind: 'ring', size: { radius: 3 } }, scales: [1, 2] }, []],
    ],
  );
});

test('an `if` statement with costly work in a branch waits with the loop that needs it', () => {
  const b = new Builder('priced');
  const order = b.input('order');
  const rush = b.yesNo(b.field(order, 'rush'));
  const rate = b.call('loadRate', [b.field(order, 'region')], { name: 'rate' });
  const dear = b.binary('+', b.binary('*', rate, b.field(order, 'weight')), b.binary('*', rate, b.field(order, 'size')));
  const fee = b.merge([[rush.yes, dear], [rush.no, 0]], { name: 'fee' });
  const row = b.uncollect(b.input('rows'));
  expect(
    b.finish({ out: b.collect(row.flow, b.binary('+', row.el, fee)) }),
    `
function priced(order, rows) {
  const out = [];
  if (rows.length > 0) {
    let fee;
    if (order.rush) {
      const rate = loadRate(order.region);
      fee = rate * order.weight + rate * order.size;
    } else {
      fee = 0;
    }
    for (const row of rows) {
      out.push(row + fee);
    }
  }
  return out;
}
`,
    [
      [{ order: { rush: true, region: 'eu', weight: 2, size: 3 }, rows: [] }, []],
      [{ order: { rush: true, region: 'eu', weight: 2, size: 3 }, rows: [1, 2] }, ['loadRate']],
      [{ order: { rush: false }, rows: [1, 2] }, []],
    ],
  );
});

test('a branch of another split\'s `if` is no shelter: a value from one case still waits for its own case', () => {
  const b = new Builder('marks');
  const mark = b.input('mark');
  const kind = b.tagged(mark, 'kind', ['dot', 'dash', 'curve']);
  const side = b.tagged(kind.curve.value, 'side', ['left', 'right']);
  const bend = b.binary('+', b.field(b.field(side.right.value, 'right'), 'bend'), 1, { name: 'bend' });
  const first = b.merge([[side.left.case, 1], [side.right.case, bend]]);
  const inner = b.merge([[side.left.case, b.binary('+', first, 1)], [side.right.case, b.binary('*', bend, bend)]]);
  expect(
    b.finish({ out: b.merge([[kind.dot.case, 0], [kind.dash.case, b.field(kind.dash.value, 'length')], [kind.curve.case, inner]]) }),
    `
function marks(mark) {
  let out;
  if (mark.kind === 'dot') {
    out = 0;
  } else if (mark.kind === 'dash') {
    out = mark.length;
  } else if (mark.kind === 'curve') {
    const bend = once(() => mark.right.bend + 1);
    out = mark.side === 'left' ? (mark.side === 'left' ? 1 : mark.side === 'right' ? bend() : unknownCase('side', mark.side)) + 1 : mark.side === 'right' ? bend() * bend() : unknownCase('side', mark.side);
  } else {
    throw new Error(\`unknown kind: \${mark.kind}\`);
  }
  return out;
}
`,
    [
      [{ mark: { kind: 'dot' } }, []],
      [{ mark: { kind: 'dash', length: 4 } }, []],
      // a left curve has no `right` field: reading it early would stop the program
      [{ mark: { kind: 'curve', side: 'left' } }, []],
      [{ mark: { kind: 'curve', side: 'right', right: { bend: 2 } } }, []],
    ],
  );
});

test('a total of every step, read back only in one case, still needs every step\'s value saved', () => {
  // Found by the random sweep (2026-12-16). Each team's hours are a total over all its members; only a
  // lead's line reads that total. The grand total feeds back into every line, so there is a second
  // pass, and it adds the team's hours up again from what the first pass saved. The hours of a staff
  // member were not saved, because the one reader of the total is in the `lead` case.
  const b = new Builder('lines');
  const team = b.uncollect(b.input('teams'), { name: 'team' });
  const member = b.uncollect(b.field(team.el, 'members'), { name: 'member' });
  const all = b.join(team.flow, member.flow);
  const role = b.tagged(member.el, 'role', ['lead', 'staff']);
  const standard = b.binary('-', b.input('week'), b.field(b.input('holidays'), 'length'));
  const hours = b.merge([[role.lead.case, standard], [role.staff.case, b.field(role.staff.value, 'hours')]]);
  const teamHours = b.sum(b.collect(member.flow, hours));
  const spare = b.binary('-', b.input('budget'), teamHours);
  const pay = b.binary('*', b.field(role.staff.value, 'hours'), b.input('rate'));
  const allCost = b.sum(b.collect(all, b.merge([[role.lead.case, spare], [role.staff.case, pay]])));
  const line = b.merge([[role.lead.case, b.binary('-', allCost, spare)], [role.staff.case, b.binary('/', pay, allCost)]]);
  const program = b.finish({ lines: b.collect(all, line) });
  const inputs: Record<string, any> = {
    teams: [{ members: [{ role: 'lead' }, { role: 'staff', hours: 30 }, { role: 'staff', hours: 20 }] }, { members: [{ role: 'staff', hours: 10 }] }],
    week: 40, holidays: ['Friday'], budget: 100, rate: 2,
  };
  const meaning = interpret(program, inputs, {});
  assert.deepEqual(meaning.lines, [120, 60 / 131, 40 / 131, 20 / 131]);
  assert.deepEqual(interpretIL(toIL(program), inputs, {}), meaning);
  assert.deepEqual(interpretIL(lower(program).fn, inputs, {}), meaning);
  assert.deepEqual(run(program, inputs, {}), meaning.lines);
});

test('a tag that is none of the cases stops the program, in a statement and in an expression', () => {
  const b = new Builder('sized');
  const shape = b.input('shape');
  const kind = b.tagged(shape, 'kind', ['ring', 'dot']);
  const program = b.finish({ size: b.merge([[kind.ring.case, b.field(kind.ring.value, 'width')], [kind.dot.case, 1]]) });
  assert.throws(() => run(program, { shape: { kind: 'blob' } }), /unknown kind: blob/);
  assert.throws(() => interpret(program, { shape: { kind: 'blob' } }), /kind is "blob"/);

  // An expression: the split is only needed in one case of another choice, so no `if` statement here can hold it.
  const c = new Builder('priced');
  const order = c.input('order');
  const rush = c.yesNo(c.field(order, 'rush'));
  const box = c.tagged(c.field(order, 'box'), 'kind', ['crate', 'bag']);
  const weight = c.merge([[box.crate.case, c.field(box.crate.value, 'tare')], [box.bag.case, 0]]);
  const priced = c.finish({ fee: c.merge([[rush.yes, weight], [rush.no, 0]]) });
  assert.match(compile(priced), /box\.kind === 'crate' \? box\.tare : box\.kind === 'bag' \? 0 : unknownCase\('kind', box\.kind\)/);
  assert.throws(() => run(priced, { order: { rush: true, box: { kind: 'tube' } } }), /unknown kind: tube/);
  // The check is a safety net, not something that must happen: a split nobody needs is not run for it.
  assert.equal(run(priced, { order: { rush: false, box: { kind: 'tube' } } }), 0);
});

test('the intermediate language: a split is two kinds of definition, not a block', () => {
  const b = new Builder('areas');
  const shape = b.uncollect(b.input('shapes'));
  const kind = b.tagged(shape.el, 'kind', ['square', 'rect']);
  const area = b.merge([
    [kind.square.case, b.binary('**', b.field(kind.square.value, 'side'), 2)],
    [kind.rect.case, b.binary('*', b.field(kind.rect.value, 'width'), b.field(kind.rect.value, 'height'))],
  ]);
  assert.equal(
    lower(b.finish({ result: b.collect(shape.flow, area) })).text,
    `areas(shapes):
  result <- loop shape in shapes:
      yield result: choose(shape, square: (shape as square).side ** 2, rect: (shape as rect).width * (shape as rect).height)
  return result
`,
  );
});
