// Option flows: the cases the examples do not cover.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Builder, check, compile, compileDetails, interpret, interpretIL, toIL, type Program } from '../src/index.js';
import { externs } from '../src/examples.js';
import { run } from '../src/run.js';

/** Compiled code must be exactly `js`, and must agree with the interpreter on `inputs`. */
function expect(program: Program, js: string, inputs: Record<string, any>, more: Record<string, unknown> = {}) {
  assert.equal(compile(program).trim(), js.trim());
  const meaning = interpret(program, inputs, { ...externs, ...more });
  assert.deepEqual(interpretIL(toIL(program), inputs, { ...externs, ...more }), meaning);
  assert.deepEqual(run(program, inputs, { ...externs, ...more }), program.outputs.length === 1 ? meaning[program.outputs[0].name] : meaning);
}

test('missing is null or undefined, and nothing else: 0, an empty string and false are there', () => {
  const b = new Builder('present');
  const v = b.option(b.input('value'));
  const program = b.finish({ seen: b.collect(v.flow, b.array([v.el])) });
  for (const value of [0, '', false, [], 'x']) {
    assert.deepEqual(run(program, { value }, {}), [value]);
    assert.deepEqual(interpret(program, { value }).seen, [value]);
  }
  assert.equal(run(program, { value: null }, {}), null);
  assert.equal(interpret(program, { value: null }).seen, null);
  // (an input that was not given at all is `undefined`)
  assert.equal(run(program, {}, {}), null);
  assert.equal(interpret(program, {}).seen, null);
});

test('collected on its own an option keeps its gap; joined into the list flow it is left out', () => {
  const b = new Builder('greetings');
  const person = b.uncollect(b.input('people'), { name: 'person' });
  const nick = b.option(b.field(person.el, 'nick'), { name: 'nick' });
  const hello = b.binary('+', 'Hi ', nick.el);
  const program = b.finish({ each: b.collect(person.flow, b.collect(nick.flow, hello)), given: b.collect(b.join(person.flow, nick.flow), hello) });
  expect(
    program,
    `
function greetings(people) {
  const given = [];
  const each = [];
  for (const person of people) {
    const nick = person.nick;
    let found = null;
    if (nick != null) {
      const t1 = 'Hi ' + nick;
      found = t1;
      given.push(t1);
    }
    each.push(found);
  }
  return { each, given };
}
`,
    { people: [{ nick: 'Al' }, {}, { nick: '' }, { nick: null }] },
  );
  assert.deepEqual(run(program, { people: [{ nick: 'Al' }, {}, { nick: '' }, { nick: null }] }, {}), { each: ['Hi Al', null, 'Hi ', null], given: ['Hi Al', 'Hi '] });
});

test('an option with nothing costly in it does not wait, even when only a loop reads it', () => {
  const b = new Builder('reduced');
  const coupon = b.option(b.input('coupon'));
  const discount = b.collect(coupon.flow, b.field(coupon.el, 'amount'), { name: 'discount' });
  const order = b.uncollect(b.input('orders'), { name: 'order' });
  expect(
    b.finish({ prices: b.collect(order.flow, b.binary('-', b.field(order.el, 'price'), b.binary('??', discount, 0))) }),
    `
function reduced(coupon, orders) {
  const discount = coupon != null ? coupon.amount : null;
  const t1 = discount ?? 0;
  const prices = [];
  for (const order of orders) {
    prices.push(order.price - t1);
  }
  return prices;
}
`,
    { coupon: { amount: 3 }, orders: [{ price: 4 }] },
  );
});

test('a costly option wanted in one case of a split is worked out in that case only', () => {
  const b = new Builder('rateFor');
  const order = b.input('order');
  const coupon = b.option(b.field(order, 'coupon'), { name: 'coupon' });
  const rate = b.collect(coupon.flow, b.call('couponRate', [b.field(coupon.el, 'code')]));
  const member = b.yesNo(b.field(order, 'member'));
  const program = b.finish({ rate: b.merge([[member.yes, rate], [member.no, 0]]) });
  expect(
    program,
    `
function rateFor(order) {
  let rate;
  if (order.member) {
    const coupon = order.coupon;
    rate = coupon != null ? couponRate(coupon.code) : null;
  } else {
    rate = 0;
  }
  return rate;
}
`,
    { order: { member: true, coupon: { code: 'SPRING' } } },
  );
  let calls = 0;
  const couponRate = () => (calls++, 0.5);
  assert.equal(run(program, { order: { member: false, coupon: { code: 'SPRING' } } }, { couponRate }), 0);
  assert.equal(run(program, { order: { member: true } }, { couponRate }), null);
  assert.equal(calls, 0);
  assert.equal(run(program, { order: { member: true, coupon: { code: 'SPRING' } } }, { couponRate }), 0.5);
  assert.equal(calls, 1);
});

test('an option opened on a value that only one case has stays in that case, cheap as it is', () => {
  const b = new Builder('caption');
  const kind = b.tagged(b.input('shape'), 'kind', ['circle', 'square']);
  const label = b.option(b.field(b.field(kind.circle.value, 'style'), 'label'), { name: 'label' });
  const text = b.collect(label.flow, b.method(label.el, 'toUpperCase'));
  const program = b.finish({ caption: b.merge([[kind.circle.case, text], [kind.square.case, 'square']]) });
  expect(
    program,
    `
function caption(shape) {
  let caption2;
  if (shape.kind === 'circle') {
    const label = shape.style.label;
    caption2 = label != null ? label.toUpperCase() : null;
  } else if (shape.kind === 'square') {
    caption2 = 'square';
  } else {
    throw new Error(\`unknown kind: \${shape.kind}\`);
  }
  return caption2;
}
`,
    { shape: { kind: 'circle', style: { label: 'sun' } } },
  );
  // a square has no `style`: reading `shape.style.label` for it would stop the program
  assert.equal(run(program, { shape: { kind: 'square' } }, {}), 'square');
  assert.equal(run(program, { shape: { kind: 'circle', style: {} } }, {}), null);
});

test('a second pass over an option reads one saved record, not a list', () => {
  const b = new Builder('profileCard');
  const user = b.option(b.call('findUser', [b.input('id')]), { name: 'user' });
  const profile = b.call('fetchProfile', [user.el], { name: 'profile' });
  const name = b.collect(user.flow, b.field(profile, 'name'), { name: 'name' });
  const badge = b.collect(user.flow, b.call('renderBadge', [profile]));
  const wants = b.yesNo(b.input('withBadge'));
  const program = b.finish({ name, badge: b.merge([[wants.yes, badge], [wants.no, null]]) });
  const calls: string[] = [];
  const more = {
    findUser: (id: number) => (calls.push('find'), id > 0 ? { id } : null),
    fetchProfile: (u: { id: number }) => (calls.push('fetch'), { name: `n${u.id}` }),
    renderBadge: (p: { name: string }) => (calls.push('render'), `[${p.name}]`),
  };
  expect(
    program,
    `
function profileCard(id, withBadge) {
  const user = findUser(id);
  let name = null;
  let savedUser = null;
  if (user != null) {
    const profile = fetchProfile(user);
    name = profile.name;
    savedUser = { profile };
  }
  let badge;
  if (withBadge) {
    badge = savedUser != null ? renderBadge(savedUser.profile) : null;
  } else {
    badge = null;
  }
  return { name, badge };
}
`,
    { id: 1, withBadge: true },
    more,
  );
  // the user is found once and the profile fetched once, whichever of the two results reads it; the badge only if wanted
  calls.length = 0;
  assert.deepEqual(run(program, { id: 1, withBadge: true }, more), { name: 'n1', badge: '[n1]' });
  assert.deepEqual(calls, ['find', 'fetch', 'render']);
  calls.length = 0;
  assert.deepEqual(run(program, { id: 1, withBadge: false }, more), { name: 'n1', badge: null });
  assert.deepEqual(calls, ['find', 'fetch']);
  calls.length = 0;
  assert.deepEqual(run(program, { id: 0, withBadge: true }, more), { name: null, badge: null });
  assert.deepEqual(calls, ['find']);
  assert.deepEqual(compileDetails(program).eager, []);
});

test('two results of one option flow, each wanted in a different case: the costly one is not worked out for the other', () => {
  // The email as given for a verified person; for anyone else, the name the email is registered to.
  // The second result is yielded from inside an option flow of its own (was the lookup's answer there?).
  const b = new Builder('contacts');
  const person = b.uncollect(b.input('people'), { name: 'person' });
  const email = b.option(b.field(person.el, 'email'), { name: 'email' });
  const given = b.collect(email.flow, email.el);
  const owner = b.option(b.call('lookupOwner', [email.el]), { name: 'owner' });
  const registered = b.collect(b.join(email.flow, owner.flow), b.field(owner.el, 'name'));
  const verified = b.yesNo(b.field(person.el, 'verified'));
  const program = b.finish({ contacts: b.collect(person.flow, b.merge([[verified.yes, given], [verified.no, registered]])) });
  let calls = 0;
  const lookupOwner = (email: string) => (calls++, email === 'bo@example.com' ? { name: 'Bo Lund' } : null);
  const people: Array<Record<string, any>> = [{ verified: true, email: 'ada@example.com' }, { verified: false, email: 'bo@example.com' }, { verified: false, email: 'cy@example.com' }, { verified: false }];
  expect(
    program,
    `
function contacts(people) {
  const contacts2 = [];
  for (const person of people) {
    const email = person.email;
    let t1;
    if (person.verified) {
      t1 = email != null ? email : null;
    } else {
      let found = null;
      if (email != null) {
        const owner = lookupOwner(email);
        if (owner != null) {
          found = owner.name;
        }
      }
      t1 = found;
    }
    contacts2.push(t1);
  }
  return contacts2;
}
`,
    { people },
    { lookupOwner },
  );
  calls = 0;
  assert.deepEqual(run(program, { people }, { lookupOwner }), ['ada@example.com', 'Bo Lund', null, null]);
  assert.equal(calls, 2);
  assert.deepEqual(compileDetails(program).eager, []);
});

test('a total and a count over a filter: one loop, both kept inside the `if`', () => {
  const b = new Builder('tally');
  const order = b.uncollect(b.input('orders'), { name: 'order' });
  const tip = b.option(b.field(order.el, 'tip'), { name: 'tip' });
  const tipped = b.join(order.flow, tip.flow);
  expect(
    b.finish({ tips: b.sum(b.collect(tipped, tip.el)), count: b.field(b.collect(tipped, 1), 'length') }),
    `
function tally(orders) {
  let tips = 0;
  const list = [];
  for (const order of orders) {
    const tip = order.tip;
    if (tip != null) {
      tips += tip;
      list.push(1);
    }
  }
  const count = list.length;
  return { tips, count };
}
`,
    { orders: [{ tip: 2 }, {}, { tip: 3 }] },
  );
});

test('an option collected inside another option flow is one value of that flow\'s step', () => {
  const b = new Builder('firstLine');
  const user = b.option(b.input('user'));
  const address = b.option(b.field(user.el, 'address'), { name: 'address' });
  const street = b.collect(address.flow, b.field(address.el, 'street'), { name: 'street' });
  const program = b.finish({ line: b.collect(user.flow, b.binary('+', b.binary('+', b.field(user.el, 'name'), ', '), b.binary('??', street, 'no address'))) });
  expect(
    program,
    `
function firstLine(user) {
  let line = null;
  if (user != null) {
    const address = user.address;
    const street = address != null ? address.street : null;
    line = user.name + ', ' + (street ?? 'no address');
  }
  return line;
}
`,
    { user: { name: 'Ada' } },
  );
  assert.equal(run(program, { user: null }, {}), null);
  assert.equal(run(program, { user: { name: 'Bo', address: { street: 'Rue 1' } } }, {}), 'Bo, Rue 1');
});

test('the kind of a collect has to agree with its flow', () => {
  const b = new Builder('p');
  const v = b.option(b.input('value'));
  const x = b.uncollect(b.input('xs'));
  const asList = b.finish({ result: b.collect(v.flow, v.el) });
  const node = asList.nodes.find((n) => n.kind === 'collect')!;
  assert.equal(node.kind === 'collect' && node.how, 'option'); // the builder reads the kind off the flow
  const wrong: Program = { ...asList, nodes: asList.nodes.map((n) => (n.kind === 'collect' ? { ...n, how: 'list' as const } : n)) };
  assert.match(check(wrong)[0].message, /collect1 collects an option flow, which gives a value that may be missing, not a list/);
  // a list flow with an option flow inside it, joined, is a list flow; two option flows joined are an option flow
  const y = b.option(x.el, { name: 'y' });
  const z = b.option(y.el, { name: 'z' });
  const filtered = b.collect(b.join(x.flow, y.flow), y.el);
  const both = b.collect(b.join(y.flow, z.flow), z.el);
  const kinds = b.finish({ filtered, both: b.collect(x.flow, both) }).nodes.flatMap((n) => (n.kind === 'collect' ? [n.how] : []));
  assert.deepEqual(kinds, ['option', 'list', 'option', 'list']);
});
