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
