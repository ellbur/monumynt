// Programs that are not well formed, and what the checker says about them.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Builder, check, compile, ProgramError, type Program } from '../src/index.js';

const messages = (p: Program) => check(p).map((x) => x.message);

test('a time-travel program: two unrelated flows combined', () => {
  const b = new Builder('p');
  const x = b.uncollect(b.input('xs'));
  const y = b.uncollect(b.input('ys'));
  const program = b.finish({ result: b.collect(x.flow, b.binary('+', x.el, y.el)) });
  const found = check(program);
  assert.equal(found.length, 1); // reported once, not again at the collect downstream
  assert.equal(found[0].node, 'op1');
  assert.match(found[0].message, /op1 combines values from two flows with no nesting between them \(uncollect1 and uncollect2\)/);
  assert.throws(() => compile(program), ProgramError);
});

test('collecting the outer flow while the value is still in the inner one', () => {
  const b = new Builder('p');
  const row = b.uncollect(b.input('rows'));
  const cell = b.uncollect(row.el);
  assert.match(messages(b.finish({ result: b.collect(row.flow, cell.el) }))[0], /collect1 closes uncollect1, but its value is still inside uncollect2\. Collect or join that inner flow first\./);
});

test('collecting a flow the value is not in', () => {
  const b = new Builder('p');
  const x = b.uncollect(b.input('xs'));
  const y = b.uncollect(b.input('ys'));
  assert.match(messages(b.finish({ result: b.collect(x.flow, y.el) }))[0], /its value is not in the flow being collected/);
});

test('an output left inside a flow', () => {
  const b = new Builder('p');
  const x = b.uncollect(b.input('xs'));
  assert.deepEqual(messages(b.finish({ result: x.el })), ['output result is still inside uncollect1: collect it first']);
});

test('join needs the inner flow opened directly inside the outer one', () => {
  const b = new Builder('p');
  const x = b.uncollect(b.input('xs'));
  const y = b.uncollect(b.input('ys'));
  assert.match(messages(b.finish({ result: b.collect(b.join(x.flow, y.flow), y.el) }))[0], /join1: the inner flow must be opened directly inside the outer flow/);

  const c = new Builder('q');
  const row = c.uncollect(c.input('rows'));
  const cell = c.uncollect(row.el);
  assert.match(messages(c.finish({ result: c.collect(c.join(cell.flow, row.flow), cell.el) }))[0], /join1: the inner flow must be opened directly inside the outer flow/);
});

test('wiring mistakes in hand-written program data', () => {
  const program: Program = {
    name: 'p',
    nodes: [
      { id: 'xs', kind: 'input', name: 'xs' },
      { id: 'u', kind: 'uncollect', from: 'list', source: { node: 'xs', port: 'out' } },
      { id: 'k', kind: 'collect', how: 'list', flow: { node: 'u', port: 'el' }, value: { node: 'u', port: 'flow' } },
      { id: 'a', kind: 'op', op: { kind: 'binary', operator: '+' }, args: [{ node: 'b', port: 'out' }, { node: 'nowhere', port: 'out' }] },
      { id: 'b', kind: 'op', op: { kind: 'unary', operator: '-' }, args: [{ node: 'c', port: 'out' }] },
      { id: 'c', kind: 'op', op: { kind: 'unary', operator: '-' }, args: [{ node: 'b', port: 'out' }] },
    ],
    outputs: [{ name: 'result', value: { node: 'xs', port: 'value' } }],
  };
  assert.deepEqual(messages(program), [
    'k.flow needs a flow wire, but u.el is a value wire',
    'k.el needs a value wire, but u.flow is a flow wire',
    'a.b: there is no node nowhere',
    'output result: xs has no output port value',
    'b depends on its own output: wires may not form a loop',
  ]);
});

// -- Case splits ------------------------------------------------------------------

const shapeSplit = () => {
  const b = new Builder('p');
  const kind = b.tagged(b.input('shape'), 'kind', ['circle', 'square']);
  return { b, kind, radius: b.field(kind.circle.value, 'radius'), side: b.field(kind.square.value, 'side') };
};

test('an output left inside a case', () => {
  const { b, radius } = shapeSplit();
  assert.deepEqual(messages(b.finish({ result: radius })), ['output result is still inside the circle case of split1: merge it first']);
});

test('combining values from two cases of one split', () => {
  const { b, kind, radius, side } = shapeSplit();
  const both = b.binary('+', radius, side);
  const found = messages(b.finish({ result: b.merge([[kind.circle.case, both], [kind.square.case, side]]) }));
  assert.equal(found.length, 1);
  assert.match(found[0], /op3 combines a value in the circle case of split1 with one in the square case: no value is in both\. Merge them first\./);
});

test('a merge that leaves a case out, or has one twice', () => {
  const { b, kind, radius } = shapeSplit();
  assert.match(messages(b.finish({ result: b.merge([[kind.circle.case, radius]]) }))[0], /merge1: no arm for the square case of split1/);
  const again = shapeSplit();
  assert.match(messages(again.b.finish({ result: again.b.merge([[again.kind.circle.case, again.radius], [again.kind.circle.case, 1]]) }))[0], /merge1: two arms for the circle case of split1/);
});

test('a merge given the other case\'s value', () => {
  const { b, kind, radius } = shapeSplit();
  assert.match(messages(b.finish({ result: b.merge([[kind.circle.case, 1], [kind.square.case, radius]]) }))[0], /merge1: the value for the square case is not in that case/);
});

test('a merge across two splits', () => {
  const b = new Builder('p');
  const first = b.yesNo(b.input('a'));
  const second = b.yesNo(b.input('b'));
  assert.match(messages(b.finish({ result: b.merge([[first.yes, 1], [second.no, 2]]) }))[0], /merge1: its arms are cases of different splits\. A merge closes one split\./);
});

test('collecting a flow while the value is still inside a case', () => {
  const b = new Builder('p');
  const shape = b.uncollect(b.input('shapes'));
  const kind = b.tagged(shape.el, 'kind', ['circle', 'square']);
  assert.match(
    messages(b.finish({ result: b.collect(shape.flow, b.field(kind.circle.value, 'radius')) }))[0],
    /collect1 closes uncollect1, but its value is still inside the circle case of split1\. Merge that split first\./,
  );
});

test('merging while the value is still inside a flow opened in the case', () => {
  const { b, kind } = shapeSplit();
  const point = b.uncollect(b.field(kind.circle.value, 'points'));
  assert.match(messages(b.finish({ result: b.merge([[kind.circle.case, point.el], [kind.square.case, 0]]) }))[0], /merge1: the value for the circle case is still inside uncollect1: collect that first/);
});

test('a split needs at least two cases, with different names', () => {
  const b = new Builder('p');
  const one = b.tagged(b.input('shape'), 'kind', ['circle']);
  assert.match(messages(b.finish({ result: b.merge([[one.circle.case, 1]]) }))[0], /split1: a split needs at least two cases/);
});

test('so far a commute takes one option flow out of the one iter flow it was opened in', () => {
  const only = /commute1: so far a commute takes one option flow out of the one iter flow it was opened in/;
  // (an iter flow out of an iter flow)
  const a = new Builder('p');
  const row = a.uncollect(a.input('rows')), cell = a.uncollect(row.el);
  const turned = a.commute(row.flow, cell.flow);
  assert.match(messages(a.finish({ out: a.collect(turned.outside, a.collect(turned.inside, cell.el)) }))[0], only);
  // (an option flow out of an option flow)
  const b = new Builder('p');
  const order = b.uncollectNullable(b.input('order')), coupon = b.uncollectNullable(b.field(order.el, 'coupon'));
  const swapped = b.commute(order.flow, coupon.flow);
  assert.match(messages(b.finish({ out: b.collectNullable(swapped.outside, b.collectNullable(swapped.inside, coupon.el)) }))[0], only);
  // (an option flow that was not opened inside the iter flow)
  const c = new Builder('p');
  const item = c.uncollect(c.input('items')), other = c.uncollectNullable(c.input('other'));
  const apart = c.commute(item.flow, other.flow);
  assert.match(messages(c.finish({ out: c.collectNullable(apart.outside, c.collect(apart.inside, item.el)) }))[0], /commute1: the inner flow must be opened directly inside the outer flow/);
});

test('what a commute does not do yet: the flow it moved inside can only be collected', () => {
  const start = () => {
    const b = new Builder('p');
    const item = b.uncollect(b.input('items'));
    const price = b.uncollectNullable(b.field(item.el, 'price'));
    return { b, item, price, every: b.commute(item.flow, price.flow) };
  };
  {
    // a second commute of the flow that was moved inside
    const { b, price, every } = start();
    const tax = b.uncollectNullable(b.field(price.el, 'tax'));
    const again = b.commute(every.inside, tax.flow);
    const program = b.finish({ out: b.collectNullable(every.outside, b.collectNullable(again.outside, b.collect(again.inside, tax.el))) });
    assert.match(messages(program)[0], /commute2: a commute of the flow another commute moved inside is not built yet/);
  }
  {
    // a join with it
    const { b, price, every } = start();
    const tax = b.uncollectNullable(b.field(price.el, 'tax'));
    const program = b.finish({ out: b.collectNullable(every.outside, b.collect(b.join(every.inside, tax.flow), tax.el)) });
    assert.match(messages(program)[0], /join1: joining the flow a commute moved inside is not built yet/);
  }
  {
    // a value from after the commute used on each step before it: the loop would need its own result
    const { b, price, every } = start();
    const total = b.sum(b.collect(every.inside, price.el));
    const program = b.finish({ out: b.collectNullable(every.outside, b.collect(every.inside, b.binary('/', price.el, total))) });
    assert.match(messages(program)[0], /combines a value inside the flow commute1 took out with one from a step of uncollect1\. That is not built yet/);
    assert.throws(() => compile(program), ProgramError);
  }
});

test('the two flows a commute gives are closed inside first, then outside', () => {
  const b = new Builder('p');
  const item = b.uncollect(b.input('items'));
  const price = b.uncollectNullable(b.field(item.el, 'price'));
  const every = b.commute(item.flow, price.flow);
  assert.deepEqual(messages(b.finish({ out: b.collect(every.inside, price.el) })), ['output out is still inside commute1: collect it first']);

  const c = new Builder('q');
  const item2 = c.uncollect(c.input('items'));
  const price2 = c.uncollectNullable(c.field(item2.el, 'price'));
  const every2 = c.commute(item2.flow, price2.flow);
  assert.match(messages(c.finish({ out: c.collect(every2.inside, c.collectNullable(every2.outside, price2.el)) }))[0], /collect1: its value is not in the flow being collected/);
});

// -- Stops (plans/early-termination.md) ---------------------------------------------

test('a stop needs a case of a step of the flow it stops', () => {
  const b = new Builder('p');
  const n = b.uncollect(b.input('numbers'));
  const flag = b.yesNo(b.input('flag'));
  const stop = b.stop(n.flow, { early: [flag.yes] });
  assert.match(messages(b.finish({ result: b.collect(stop.flow, n.el) }))[0], /the case it stops on as early is not a case of a step of the flow being stopped/);
});

test('the ordinary collect of a stopped flow may only read what every step that goes on is sure to have', () => {
  const b = new Builder('p');
  const token = b.uncollect(b.input('tokens'));
  const s = b.tagged(token.el, 'kind', ['break', 'invalid', 'char']);
  const stop = b.stop(token.flow, { break: [s.break.case] });
  // (a step that goes on may be an invalid token as well as a char)
  assert.match(messages(b.finish({ result: b.collect(stop.flow, b.field(s.char.value, 'text')) }))[0], /a step that does not stop the flow may be in another case\. Merge first, or stop on the other cases too\./);
});

test('what a stop hands on is outside the loop: it does not mix with a step of the flow', () => {
  const b = new Builder('p');
  const n = b.uncollect(b.input('numbers'));
  const neg = b.yesNo(b.binary('<', n.el, 0));
  const stop = b.stop(n.flow, { negative: [neg.yes, n.el] });
  const found = messages(b.finish({ result: b.collect(n.flow, b.binary('-', n.el, stop.on.negative.values[0])) }));
  assert.match(found[0], /not built yet/);
});

test('not built yet: a join or a commute of the flow a stop hands on, and a stop of two joined flows', () => {
  {
    const b = new Builder('p');
    const row = b.uncollect(b.input('rows'));
    const n = b.uncollect(row.el);
    const neg = b.yesNo(b.binary('<', n.el, 0));
    const stop = b.stop(n.flow, { negative: [neg.yes] });
    assert.match(messages(b.finish({ result: b.collect(b.join(row.flow, stop.flow), n.el) }))[0], /joining the flow a stop hands on is not built yet/);
  }
  {
    const b = new Builder('p');
    const row = b.uncollect(b.input('rows'));
    const n = b.uncollect(row.el);
    const neg = b.yesNo(b.binary('<', n.el, 0));
    const stop = b.stop(b.join(row.flow, n.flow), { negative: [neg.yes] });
    assert.match(messages(b.finish({ result: b.collectBefore(stop.flow, n.el) }))[0], /so far a stop ends one iter flow, and not two joined into one/);
  }
});
