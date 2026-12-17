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
  const v = b.uncollectNullable(b.input('value'));
  const program = b.finish({ seen: b.collectNullable(v.flow, b.array([v.el])) });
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

test('closed on its own with a nullable collect an option flow keeps its gap; joined into the iter flow it is left out', () => {
  const b = new Builder('greetings');
  const person = b.uncollect(b.input('people'), { name: 'person' });
  const nick = b.uncollectNullable(b.field(person.el, 'nick'), { name: 'nick' });
  const hello = b.binary('+', 'Hi ', nick.el);
  const program = b.finish({ each: b.collect(person.flow, b.collectNullable(nick.flow, hello)), given: b.collect(b.join(person.flow, nick.flow), hello) });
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
  const coupon = b.uncollectNullable(b.input('coupon'));
  const discount = b.collectNullable(coupon.flow, b.field(coupon.el, 'amount'), { name: 'discount' });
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
  const coupon = b.uncollectNullable(b.field(order, 'coupon'), { name: 'coupon' });
  const rate = b.collectNullable(coupon.flow, b.call('couponRate', [b.field(coupon.el, 'code')]));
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
  const label = b.uncollectNullable(b.field(b.field(kind.circle.value, 'style'), 'label'), { name: 'label' });
  const text = b.collectNullable(label.flow, b.method(label.el, 'toUpperCase'));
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
  const user = b.uncollectNullable(b.call('findUser', [b.input('id')]), { name: 'user' });
  const profile = b.call('fetchProfile', [user.el], { name: 'profile' });
  const name = b.collectNullable(user.flow, b.field(profile, 'name'), { name: 'name' });
  const badge = b.collectNullable(user.flow, b.call('renderBadge', [profile]));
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
  const email = b.uncollectNullable(b.field(person.el, 'email'), { name: 'email' });
  const given = b.collectNullable(email.flow, email.el);
  const owner = b.uncollectNullable(b.call('lookupOwner', [email.el]), { name: 'owner' });
  const registered = b.collectNullable(b.join(email.flow, owner.flow), b.field(owner.el, 'name'));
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
  const tip = b.uncollectNullable(b.field(order.el, 'tip'), { name: 'tip' });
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
  const user = b.uncollectNullable(b.input('user'));
  const address = b.uncollectNullable(b.field(user.el, 'address'), { name: 'address' });
  const street = b.collectNullable(address.flow, b.field(address.el, 'street'), { name: 'street' });
  const program = b.finish({ line: b.collectNullable(user.flow, b.binary('+', b.binary('+', b.field(user.el, 'name'), ', '), b.binary('??', street, 'no address'))) });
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

test('a collect says its own kind, and so far each kind closes one kind of flow', () => {
  // The program picks the collect; nothing reads it off the flow. A list collect of an option flow
  // and a nullable collect of an iter flow are not built, and are turned down by name.
  const one = (build: (b: Builder) => Parameters<Builder['finish']>[0]) => {
    const b = new Builder('p');
    return b.finish(build(b));
  };
  const listOfOption = one((b) => {
    const v = b.uncollectNullable(b.input('value'));
    return { result: b.collect(v.flow, v.el) };
  });
  assert.match(check(listOfOption)[0].message, /collect1 is a list collect, which closes an iter flow, and this is an option flow/);
  const nullableOfIter = one((b) => {
    const x = b.uncollect(b.input('xs'));
    return { result: b.collectNullable(x.flow, x.el) };
  });
  assert.match(check(nullableOfIter)[0].message, /collect1 is a nullable collect, which closes an option flow, and this is an iter flow/);
  // an iter flow with an option flow inside it, joined, is an iter flow; two option flows joined are an option flow
  const joined = one((b) => {
    const x = b.uncollect(b.input('xs'));
    const y = b.uncollectNullable(x.el, { name: 'y' });
    const z = b.uncollectNullable(y.el, { name: 'z' });
    const filtered = b.collect(b.join(x.flow, y.flow), y.el);
    const both = b.collectNullable(b.join(y.flow, z.flow), z.el);
    return { filtered, both: b.collect(x.flow, both) };
  });
  assert.deepEqual(check(joined), []);
  const mixed = one((b) => {
    const x = b.uncollect(b.input('xs'));
    const y = b.uncollectNullable(x.el, { name: 'y' });
    return { result: b.collectNullable(b.join(x.flow, y.flow), y.el) };
  });
  assert.match(check(mixed)[0].message, /is a nullable collect, which closes an option flow, and this is an iter flow/);
});
