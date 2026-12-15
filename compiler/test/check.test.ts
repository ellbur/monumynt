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
      { id: 'u', kind: 'uncollect', flow: 'list', source: { node: 'xs', port: 'out' } },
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
