// Example programs: each one small, each showing one thing about how a
// diagram becomes JavaScript. They are the test suite's main input
// (test/examples.test.ts) and the source of EXAMPLES.md.

import { Builder, type Value } from './build.js';
import type { Externs } from './interpret.js';
import type { Json, Program } from './program.js';

export interface Example {
  title: string;
  /** What the example shows, in plain words. */
  about: string;
  program: Program;
  /** A sample run: these inputs must give this result. */
  inputs: Record<string, Json>;
  result: Json;
  /** The JavaScript the compiler is expected to produce, exactly. */
  js: string;
}

/** Functions the examples call that JavaScript does not have built in. */
export const externs: Externs = {
  /** Stands for something slow, like a lookup over the network. */
  loadRates: (region: string) => ({ eu: { standard: 0.2, reduced: 0.05 }, uk: { standard: 0.2, reduced: 0 } })[region],
  /** Another slow lookup. */
  courierFee: (region: string) => ({ north: 6, south: 4 })[region],
  /** And another: what a coupon takes off, as a fraction. */
  couponRate: (code: string) => ({ SPRING: 0.25 })[code] ?? 0,
};

function fahrenheit(): Example {
  const b = new Builder('fahrenheit');
  const temp = b.uncollect(b.input('temps'));
  const f = b.binary('+', b.binary('/', b.binary('*', temp.el, 9), 5), 32);
  return {
    title: 'One list in, one list out',
    about:
      'The uncollect becomes the loop and the collect becomes the list being filled. ' +
      'The three arithmetic nodes are each used once, so they are written as one expression where the value is needed.',
    program: b.finish({ result: b.collect(temp.flow, f) }),
    inputs: { temps: [0, 100, -40, 20] },
    result: [32, 212, -40, 68],
    js: `
function fahrenheit(temps) {
  const result = [];
  for (const temp of temps) {
    result.push(temp * 9 / 5 + 32);
  }
  return result;
}
`,
  };
}

function shout(): Example {
  const b = new Builder('shout');
  const word = b.uncollect(b.input('words'));
  return {
    title: 'One flow, collected twice',
    about: 'Two collects read the same flow. The diagram has one uncollect, so the code has one loop, with a push for each collect.',
    program: b.finish({
      loud: b.collect(word.flow, b.method(word.el, 'toUpperCase')),
      lengths: b.collect(word.flow, b.field(word.el, 'length')),
    }),
    inputs: { words: ['tea', 'biscuit'] },
    result: { loud: ['TEA', 'BISCUIT'], lengths: [3, 7] },
    js: `
function shout(words) {
  const loud = [];
  const lengths = [];
  for (const word of words) {
    loud.push(word.toUpperCase());
    lengths.push(word.length);
  }
  return { loud, lengths };
}
`,
  };
}

function rectangles(): Example {
  const b = new Builder('rectangles');
  const shape = b.uncollect(b.input('shapes'));
  const area = b.binary('*', b.field(shape.el, 'width'), b.field(shape.el, 'height'), { name: 'area' });
  return {
    title: 'A wire with two ends',
    about: 'The area wire goes to two places, so it gets a name and is worked out once per element. Wires with one end stay unnamed.',
    program: b.finish({
      areas: b.collect(shape.flow, area),
      roomy: b.collect(shape.flow, b.binary('>', area, b.input('limit'))),
    }),
    inputs: { shapes: [{ width: 2, height: 3 }, { width: 5, height: 4 }], limit: 10 },
    result: { areas: [6, 20], roomy: [false, true] },
    js: `
function rectangles(shapes, limit) {
  const areas = [];
  const roomy = [];
  for (const shape of shapes) {
    const area = shape.width * shape.height;
    areas.push(area);
    roomy.push(area > limit);
  }
  return { areas, roomy };
}
`,
  };
}

function withTax(): Example {
  const b = new Builder('withTax');
  const prices = b.input('prices');
  const factor = b.binary('+', 1, b.binary('/', b.input('taxPercent'), 100), { name: 'factor' });
  const price = b.uncollect(prices);
  return {
    title: 'Outside the flow means outside the loop',
    about:
      'The tax factor is made from inputs alone. In the diagram it does not sit to the right of the flow wire, so in the code it is worked out once, before the loop. ' +
      'Because it is used from inside the loop, it is a `const` of its own rather than being written where it is used.',
    program: b.finish({ result: b.collect(price.flow, b.binary('*', price.el, factor)) }),
    inputs: { prices: [10, 250], taxPercent: 20 },
    result: [12, 300],
    js: `
function withTax(prices, taxPercent) {
  const factor = 1 + taxPercent / 100;
  const result = [];
  for (const price of prices) {
    result.push(price * factor);
  }
  return result;
}
`,
  };
}

function priced(): Example {
  const b = new Builder('priced');
  const rates = b.call('loadRates', [b.input('region')], { name: 'rates' });
  const order = b.uncollect(b.input('orders'));
  const rate = b.index(rates, b.field(order.el, 'band'));
  return {
    title: 'A costly value waits until the loop needs it',
    about:
      'The table of rates comes from a call, which may be slow. Like the tax factor above, it sits outside the flow, so it is worked out once. ' +
      'But the diagram does not say *when* a node runs, only what it feeds: a node runs if something needs its value. With no orders, nothing needs the rates, so the call must not be made. ' +
      'The list tells us in advance whether the loop will take a step, so the code asks. The tax factor above needs no such care: arithmetic costs nothing, and nobody can tell whether it ran.',
    program: b.finish({ result: b.collect(order.flow, b.binary('*', b.field(order.el, 'price'), b.binary('+', 1, rate))) }),
    inputs: { orders: [{ price: 10, band: 'standard' }, { price: 20, band: 'reduced' }], region: 'eu' },
    result: [12, 21],
    js: `
function priced(region, orders) {
  const result = [];
  if (orders.length > 0) {
    const rates = loadRates(region);
    for (const order of orders) {
      result.push(order.price * (1 + rates[order.band]));
    }
  }
  return result;
}
`,
  };
}

function settled(): Example {
  const b = new Builder('settled');
  const rates = b.call('loadRates', [b.input('region')], { name: 'rates' });
  const order = b.uncollect(b.input('orders'));
  const refund = b.uncollect(b.input('refunds'));
  const withTax = (amount: Value, band: Value) => b.binary('*', amount, b.binary('+', 1, b.index(rates, band)));
  return {
    title: 'A costly value two loops need',
    about:
      'The same table of rates, now used by two loops over two different lists. It must be fetched if either list has an entry, once, and not at all if both are empty. ' +
      'No one `if` around one loop can say that. So the value is kept in a `once` cell: `rates()` makes the call the first time it is asked, and hands back the same table after that.',
    program: b.finish({
      charges: b.collect(order.flow, withTax(b.field(order.el, 'price'), b.field(order.el, 'band'))),
      credits: b.collect(refund.flow, withTax(b.field(refund.el, 'amount'), b.field(refund.el, 'band'))),
    }),
    inputs: { region: 'eu', orders: [{ price: 100, band: 'standard' }, { price: 40, band: 'reduced' }], refunds: [{ amount: 50, band: 'standard' }] },
    result: { charges: [120, 42], credits: [60] },
    js: `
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

function settled(region, orders, refunds) {
  const rates = once(() => loadRates(region));
  const charges = [];
  for (const order of orders) {
    charges.push(order.price * (1 + rates()[order.band]));
  }
  const credits = [];
  for (const refund of refunds) {
    credits.push(refund.amount * (1 + rates()[refund.band]));
  }
  return { charges, credits };
}
`,
  };
}

function squareTable(): Example {
  const b = new Builder('squareTable');
  const row = b.uncollect(b.input('rows'));
  const cell = b.uncollect(row.el, { name: 'cell' });
  const squares = b.collect(cell.flow, b.binary('*', cell.el, cell.el), { name: 'squares' });
  return {
    title: 'A flow inside a flow',
    about:
      'Each row is itself a list, opened inside the flow of rows. The inner collect closes the inner flow, giving one list per row. ' +
      'That list is a value in the outer flow, and the outer collect gathers it.',
    program: b.finish({ result: b.collect(row.flow, squares) }),
    inputs: { rows: [[1, 2], [3], []] },
    result: [[1, 4], [9], []],
    js: `
function squareTable(rows) {
  const result = [];
  for (const row of rows) {
    const squares = [];
    for (const cell of row) {
      squares.push(cell * cell);
    }
    result.push(squares);
  }
  return result;
}
`,
  };
}

function tagIndex(): Example {
  const b = new Builder('tagIndex');
  const post = b.uncollect(b.input('posts'));
  const tag = b.uncollect(b.field(post.el, 'tags'));
  const both = b.join(post.flow, tag.flow);
  return {
    title: 'Join: two flows become one',
    about:
      'Joining the flow of posts with the flow of each post\'s tags gives one flow, and collecting it gives one flat list. ' +
      'The list is declared outside both loops and filled in the inner one. The title belongs to the outer flow only, so it is read once per post, not once per tag.',
    program: b.finish({ result: b.collect(both, b.object({ tag: tag.el, title: b.field(post.el, 'title') })) }),
    inputs: { posts: [{ title: 'Soup', tags: ['food', 'winter'] }, { title: 'Skis', tags: ['winter'] }] },
    result: [{ tag: 'food', title: 'Soup' }, { tag: 'winter', title: 'Soup' }, { tag: 'winter', title: 'Skis' }],
    js: `
function tagIndex(posts) {
  const result = [];
  for (const post of posts) {
    const title = post.title;
    for (const tag of post.tags) {
      result.push({ tag, title });
    }
  }
  return result;
}
`,
  };
}

function menu(): Example {
  const b = new Builder('menu');
  const size = b.uncollect(b.input('sizes'));
  const drink = b.uncollect(b.input('drinks'), { within: size.flow });
  return {
    title: 'Two unrelated lists',
    about:
      'Sizes and drinks know nothing about each other, so the program has to say which loop is the inner one: ' +
      'the drinks are opened within the flow of sizes. Without that the program is a time-travel program, and the compiler refuses it.',
    program: b.finish({ result: b.collect(b.join(size.flow, drink.flow), b.object({ size: size.el, drink: drink.el })) }),
    inputs: { sizes: ['small', 'large'], drinks: ['tea', 'cocoa'] },
    result: [{ size: 'small', drink: 'tea' }, { size: 'small', drink: 'cocoa' }, { size: 'large', drink: 'tea' }, { size: 'large', drink: 'cocoa' }],
    js: `
function menu(sizes, drinks) {
  const result = [];
  for (const size of sizes) {
    for (const drink of drinks) {
      result.push({ size, drink });
    }
  }
  return result;
}
`,
  };
}

function teamTotals(): Example {
  const b = new Builder('teamTotals');
  const team = b.uncollect(b.input('teams'));
  const member = b.uncollect(b.field(team.el, 'members'));
  const scores = b.collect(member.flow, b.field(member.el, 'score'), { name: 'scores' });
  return {
    title: 'A sum is a running total',
    about:
      'The diagram gathers each team\'s scores into a list and wires the list into `sum`. The compiler knows what a sum is: adding up, one entry at a time. ' +
      'So the loop that would have filled the list keeps a running total instead, and the list, which nothing else reads, is never built. ' +
      'The inner loop has to finish before its total can be used, so the statements in the outer loop body are ordered: total, inner loop, then the push that uses it.',
    program: b.finish({ result: b.collect(team.flow, b.sum(scores)) }),
    inputs: { teams: [{ members: [{ score: 3 }, { score: 4 }] }, { members: [] }, { members: [{ score: 10 }] }] },
    result: [7, 0, 10],
    js: `
function teamTotals(teams) {
  const result = [];
  for (const team of teams) {
    let total = 0;
    for (const member of team.members) {
      total += member.score;
    }
    result.push(total);
  }
  return result;
}
`,
  };
}

function budgetShares(): Example {
  const b = new Builder('budgetShares');
  const month = b.uncollect(b.input('months'));
  const expense = b.uncollect(month.el, { name: 'expense' });
  const total = b.sum(b.input('budgets'), { name: 'total' });
  const shares = b.collect(expense.flow, b.binary('/', expense.el, total), { name: 'shares' });
  return {
    title: 'A whole loop can wait too',
    about:
      'Each expense as a share of the total budget, month by month. Adding up the budgets is a loop of its own, and its total is only needed where an expense is divided by it: two loops down. ' +
      'With no months, or with months that have no expenses, nothing needs the total, so the adding loop must not run. No one list says when that is: `months.length > 0` would be wrong for a year of empty months. ' +
      'So the whole loop waits in a `once` cell. The first expense that asks for `total()` runs it, and every later one reads the same number.',
    program: b.finish({ result: b.collect(month.flow, shares) }),
    inputs: { months: [[30, 60], [], [10]], budgets: [120, 80] },
    result: [[0.15, 0.3], [], [0.05]],
    js: `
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

function budgetShares(months, budgets) {
  const total = once(() => {
    let total = 0;
    for (const budget of budgets) {
      total += budget;
    }
    return total;
  });
  const result = [];
  for (const month of months) {
    const shares = [];
    for (const expense of month) {
      shares.push(expense / total());
    }
    result.push(shares);
  }
  return result;
}
`,
  };
}

function costShares(): Example {
  const b = new Builder('costShares');
  const order = b.uncollect(b.input('orders'));
  const cost = b.binary('*', b.field(order.el, 'price'), b.field(order.el, 'quantity'));
  const costs = b.collect(order.flow, cost, { name: 'costs' });
  const total = b.sum(costs, { name: 'total' });
  return {
    title: 'A collect that feeds back into its own flow',
    about:
      'Each order\'s share needs the total, and the total needs every order\'s cost. One loop cannot do both: the list of costs is not finished until the loop ends. ' +
      'So there are two loops. The diagram has one cost node per order, so each cost is worked out once: the second loop does not multiply again, it walks the costs the first loop gathered. ' +
      'Here the program already collects exactly the value the second loop needs, so that list is the one it walks. ' +
      'The total is a running sum that the first loop keeps as it goes.',
    program: b.finish({ result: b.collect(order.flow, b.binary('/', cost, total)) }),
    inputs: { orders: [{ price: 2, quantity: 3 }, { price: 10, quantity: 1 }, { price: 1, quantity: 4 }] },
    result: [0.3, 0.5, 0.2],
    js: `
function costShares(orders) {
  const costs = [];
  let total = 0;
  for (const order of orders) {
    const cost = order.price * order.quantity;
    costs.push(cost);
    total += cost;
  }
  const result = [];
  for (const cost of costs) {
    result.push(cost / total);
  }
  return result;
}
`,
  };
}

function invoice(): Example {
  const b = new Builder('invoice');
  const order = b.uncollect(b.input('orders'));
  const cost = b.binary('*', b.field(order.el, 'price'), b.field(order.el, 'quantity'), { name: 'cost' });
  const total = b.sum(b.collect(order.flow, cost, { name: 'costs' }), { name: 'total' });
  const line = b.object({ name: b.field(order.el, 'name'), cost, share: b.binary('/', cost, total) });
  return {
    title: 'Several values carried to the second loop',
    about:
      'Each line of the invoice needs the order (for its name), its cost, and the total. The second loop needs two things from the first for each order: the order and the cost. ' +
      'The first loop saves them together, one small record per order, and the second loop walks the records. ' +
      'The name is read in the second loop because only the second loop uses it: nothing is saved just in case. ' +
      'The diagram\'s list of costs is only there to be summed, so it is never built: the first loop keeps the total as it goes.',
    program: b.finish({ result: b.collect(order.flow, line) }),
    inputs: { orders: [{ name: 'tea', price: 2, quantity: 3 }, { name: 'pot', price: 10, quantity: 1 }, { name: 'milk', price: 1, quantity: 4 }] },
    result: [{ name: 'tea', cost: 6, share: 0.3 }, { name: 'pot', cost: 10, share: 0.5 }, { name: 'milk', cost: 4, share: 0.2 }],
    js: `
function invoice(orders) {
  let total = 0;
  const savedOrders = [];
  for (const order of orders) {
    const cost = order.price * order.quantity;
    total += cost;
    savedOrders.push({ order, cost });
  }
  const result = [];
  for (const { order, cost } of savedOrders) {
    result.push({ name: order.name, cost, share: cost / total });
  }
  return result;
}
`,
  };
}

function gridShares(): Example {
  const b = new Builder('gridShares');
  const row = b.uncollect(b.input('rows'));
  const cell = b.uncollect(row.el, { name: 'cell' });
  const size = b.call('Math.abs', [cell.el], { name: 'size' });
  const total = b.sum(b.collect(b.join(row.flow, cell.flow), size, { name: 'all' }), { name: 'total' });
  const shares = b.collect(cell.flow, b.binary('/', size, total), { name: 'shares' });
  return {
    title: 'Carrying values across a flow inside a flow',
    about:
      'Each cell\'s size as a share of the whole grid\'s total, keeping the rows. The total needs every cell of every row, so both loops, outer and inner, have to finish before any share is known. ' +
      'The sizes are saved in the same shape as the loops that made them: a list per row, and a list of those. The second pair of loops walks that, row by row and size by size, so each share lines up with its cell without any counting. ' +
      'The total is a running sum kept by the first pair of loops, added to once per cell.',
    program: b.finish({ result: b.collect(row.flow, shares) }),
    inputs: { rows: [[1, -3], [4], []] },
    result: [[0.125, 0.375], [0.5], []],
    js: `
function gridShares(rows) {
  let total = 0;
  const saved = [];
  for (const row of rows) {
    const sizes = [];
    for (const cell of row) {
      const size = Math.abs(cell);
      total += size;
      sizes.push(size);
    }
    saved.push(sizes);
  }
  const result = [];
  for (const sizes of saved) {
    const shares = [];
    for (const size of sizes) {
      shares.push(size / total);
    }
    result.push(shares);
  }
  return result;
}
`,
  };
}

function shipping(): Example {
  const b = new Builder('shipping');
  const order = b.uncollect(b.input('orders'));
  const express = b.yesNo(b.field(order.el, 'express'));
  const cost = b.merge([
    [express.yes, b.binary('*', b.field(order.el, 'weight'), 3)],
    [express.no, 5],
  ]);
  return {
    title: 'A yes/no split',
    about:
      'Each order ships express or not. The split takes the value itself and gives two case wires, yes and no. Nothing else is wired in to decide. ' +
      'The merge closes the split: one value comes out, whichever case it was. Each case\'s value is a plain expression here, so the code is `test ? a : b`. ' +
      'The test is the value itself, the way JavaScript\'s own `if` would take it.',
    program: b.finish({ result: b.collect(order.flow, cost) }),
    inputs: { orders: [{ express: true, weight: 4 }, { express: false, weight: 9 }] },
    result: [12, 5],
    js: `
function shipping(orders) {
  const result = [];
  for (const order of orders) {
    result.push(order.express ? order.weight * 3 : 5);
  }
  return result;
}
`,
  };
}

function areas(): Example {
  const b = new Builder('areas');
  const shape = b.uncollect(b.input('shapes'));
  const kind = b.tagged(shape.el, 'kind', ['square', 'rect']);
  const area = b.merge([
    [kind.square.case, b.binary('**', b.field(kind.square.value, 'side'), 2)],
    [kind.rect.case, b.binary('*', b.field(kind.rect.value, 'width'), b.field(kind.rect.value, 'height'))],
  ], { name: 'area' });
  return {
    title: 'A split by what kind of thing a value is',
    about:
      'A shape is a square or a rectangle, and says which in its `kind`. The split gives each case a case wire and a value wire: the same shape, now known to be a square (or a rectangle). ' +
      'A square\'s side is read from the square\'s wire, so that read is inside the square case and can never run for a rectangle. ' +
      'The diagram has no test in it. The tests (`shape.kind === \'square\'`) appear only when the JavaScript is written. Every case gets one, and the `else` is for a shape whose `kind` is neither: the diagram says there are two kinds, the compiled code does not take that on trust.',
    program: b.finish({ result: b.collect(shape.flow, area) }),
    inputs: { shapes: [{ kind: 'square', side: 3 }, { kind: 'rect', width: 2, height: 5 }] },
    result: [9, 10],
    js: `
function areas(shapes) {
  const result = [];
  for (const shape of shapes) {
    let area;
    if (shape.kind === 'square') {
      area = shape.side ** 2;
    } else if (shape.kind === 'rect') {
      area = shape.width * shape.height;
    } else {
      throw new Error(\`unknown kind: \${shape.kind}\`);
    }
    result.push(area);
  }
  return result;
}
`,
  };
}

function salesTax(): Example {
  const b = new Builder('salesTax');
  const order = b.input('order');
  const taxed = b.yesNo(b.field(order, 'taxed'));
  const rates = b.call('loadRates', [b.field(order, 'region')], { name: 'rates' });
  const tax = b.binary(
    '+',
    b.binary('*', b.field(order, 'price'), b.field(rates, 'standard')),
    b.binary('*', b.field(order, 'shipping'), b.field(rates, 'reduced')),
  );
  return {
    title: 'A case with work of its own',
    about:
      'Only a taxed order needs the rates, and looking them up is slow. The lookup is wired only into the yes case\'s value, so it must not run for an order that is not taxed. ' +
      'It is used twice there, so it needs a name, and a name needs a statement. The split is then written as an `if` statement with a block per case, and the lookup is an ordinary `const` in the one block that needs it.',
    program: b.finish({ tax: b.merge([[taxed.yes, tax], [taxed.no, 0]]) }),
    inputs: { order: { taxed: true, region: 'eu', price: 50, shipping: 20 } },
    result: 11,
    js: `
function salesTax(order) {
  let tax;
  if (order.taxed) {
    const rates = loadRates(order.region);
    tax = order.price * rates.standard + order.shipping * rates.reduced;
  } else {
    tax = 0;
  }
  return tax;
}
`,
  };
}

function strokes(): Example {
  const b = new Builder('strokes');
  const mark = b.uncollect(b.input('marks'));
  const kind = b.tagged(mark.el, 'kind', ['dot', 'line', 'path']);
  const total = b.sum(b.field(kind.path.value, 'segments'));
  const length = b.merge([[kind.dot.case, 0], [kind.line.case, b.field(kind.line.value, 'length')], [kind.path.case, total]], { name: 'length' });
  return {
    title: 'Three cases, one with a loop inside',
    about:
      'A mark on a page is a dot, a line, or a path of several segments. Its length is nothing, its own length, or the total of its segments. ' +
      'Three cases, so three tests: `if`, `else if`, `else if`, and an `else` that stops the program if a mark is none of them. The loop that adds up the segments is inside the path case, so it sits in that block and runs for paths only.',
    program: b.finish({ result: b.collect(mark.flow, length) }),
    inputs: { marks: [{ kind: 'dot' }, { kind: 'path', segments: [3, 4, 5] }, { kind: 'line', length: 7 }] },
    result: [0, 12, 7],
    js: `
function strokes(marks) {
  const result = [];
  for (const mark of marks) {
    let length;
    if (mark.kind === 'dot') {
      length = 0;
    } else if (mark.kind === 'line') {
      length = mark.length;
    } else if (mark.kind === 'path') {
      let total = 0;
      for (const segment of mark.segments) {
        total += segment;
      }
      length = total;
    } else {
      throw new Error(\`unknown kind: \${mark.kind}\`);
    }
    result.push(length);
  }
  return result;
}
`,
  };
}

function cardFees(): Example {
  const b = new Builder('cardFees');
  const payment = b.uncollect(b.input('payments'));
  const kind = b.tagged(payment.el, 'kind', ['card', 'cash']);
  const cardFee = b.binary('*', b.field(kind.card.value, 'amount'), 0.03, { name: 'cardFee' });
  const fee = b.merge([[kind.card.case, cardFee], [kind.cash.case, 0]], { name: 'fee' });
  const net = b.merge([[kind.card.case, b.binary('-', b.field(kind.card.value, 'amount'), cardFee)], [kind.cash.case, b.field(kind.cash.value, 'amount')]], { name: 'net' });
  return {
    title: 'One split, two merges',
    about:
      'A card payment costs a fee and a cash payment does not. Two values come out of the one split: the fee, and what is left. ' +
      'The diagram has one split, so the code has one `if`, and each block settles both values. The card fee is worked out once, in the card block, and used for both.',
    program: b.finish({ fees: b.collect(payment.flow, fee), nets: b.collect(payment.flow, net) }),
    inputs: { payments: [{ kind: 'card', amount: 100 }, { kind: 'cash', amount: 40 }] },
    result: { fees: [3, 0], nets: [97, 40] },
    js: `
function cardFees(payments) {
  const fees = [];
  const nets = [];
  for (const payment of payments) {
    let fee;
    let net;
    if (payment.kind === 'card') {
      const cardFee = payment.amount * 0.03;
      fee = cardFee;
      net = payment.amount - cardFee;
    } else if (payment.kind === 'cash') {
      fee = 0;
      net = payment.amount;
    } else {
      throw new Error(\`unknown kind: \${payment.kind}\`);
    }
    fees.push(fee);
    nets.push(net);
  }
  return { fees, nets };
}
`,
  };
}

function feeShares(): Example {
  const b = new Builder('feeShares');
  const parcel = b.uncollect(b.input('parcels'));
  const kind = b.tagged(parcel.el, 'kind', ['courier', 'pickup']);
  const fee = b.call('courierFee', [b.field(kind.courier.value, 'region')], { name: 'fee' });
  const cost = b.merge([[kind.courier.case, fee], [kind.pickup.case, 0]], { name: 'cost' });
  const total = b.sum(b.collect(parcel.flow, cost, { name: 'costs' }), { name: 'total' });
  const share = b.merge([[kind.courier.case, b.binary('/', fee, total)], [kind.pickup.case, 0]], { name: 'share' });
  return {
    title: 'A second loop that needs what one case worked out',
    about:
      'Each parcel\'s share of the total delivery cost. A courier parcel costs a fee that has to be looked up; a pickup costs nothing. ' +
      'The total needs every fee, so the shares wait for a second loop, and the second loop needs each courier parcel\'s fee again. ' +
      'The fee only exists for courier parcels, so it cannot be saved on every step. What is saved is a record that says which case the step was in, and holds what that case worked out: `{ kind: \'courier\', fee }` or `{ kind: \'pickup\' }`. ' +
      'The second loop splits the saved record as the first loop split the parcel, and reads the fee only in the courier case. The lookup runs once per courier parcel. ' +
      'The first loop checks the tag (a parcel comes from outside); the second does not, because the first loop made the record.',
    program: b.finish({ result: b.collect(parcel.flow, share) }),
    inputs: { parcels: [{ kind: 'courier', region: 'north' }, { kind: 'pickup' }, { kind: 'courier', region: 'south' }] },
    result: [0.6, 0, 0.4],
    js: `
function feeShares(parcels) {
  let total = 0;
  const savedParcels = [];
  for (const parcel of parcels) {
    let cost;
    let savedParcel;
    if (parcel.kind === 'courier') {
      const fee = courierFee(parcel.region);
      cost = fee;
      savedParcel = { kind: 'courier', fee };
    } else if (parcel.kind === 'pickup') {
      cost = 0;
      savedParcel = { kind: 'pickup' };
    } else {
      throw new Error(\`unknown kind: \${parcel.kind}\`);
    }
    total += cost;
    savedParcels.push(savedParcel);
  }
  const result = [];
  for (const savedParcel of savedParcels) {
    result.push(savedParcel.kind === 'courier' ? savedParcel.fee / total : 0);
  }
  return result;
}
`,
  };
}

function giftShares(): Example {
  const b = new Builder('giftShares');
  const order = b.uncollect(b.input('orders'));
  const rush = b.yesNo(b.field(order.el, 'rush'));
  const gift = b.yesNo(b.field(order.el, 'gift'));
  const fee = b.call('courierFee', [b.field(order.el, 'region')], { name: 'fee' });
  const cost = b.merge([[rush.yes, b.binary('+', b.field(order.el, 'price'), fee)], [rush.no, b.field(order.el, 'price')]], { name: 'cost' });
  const total = b.sum(b.collect(order.flow, cost, { name: 'costs' }), { name: 'total' });
  const shown = b.merge([[gift.yes, fee], [gift.no, b.field(order.el, 'price')]], { name: 'shown' });
  const share = b.binary('/', shown, total, { name: 'share' });
  return {
    title: 'A value neither loop is sure to need',
    about:
      'A rush order pays the courier fee on top of its price. The result is a share of all costs for each order: the price\'s share, or for a gift the share the fee would be. ' +
      'So the first loop needs an order\'s fee only if it is a rush order, and the second only if it is a gift. Nothing says any one order\'s fee will be wanted at all, and the lookup is slow. ' +
      'The first loop saves the fee without working it out: a `once` cell, saved as it is (`hold(fee)` in the intermediate language). Each loop asks the cell when it needs the fee (`ask`). ' +
      'Whichever asks first runs the lookup, the other gets the same value, and for an order that is neither rush nor a gift the lookup never runs. ' +
      'This is the fallback, not the usual form. If the second loop needed every order\'s fee, the first loop would just look each one up and save the number, with no cell.',
    program: b.finish({ result: b.collect(order.flow, share) }),
    inputs: { orders: [{ rush: true, gift: false, region: 'north', price: 10 }, { rush: false, gift: true, region: 'south', price: 14 }, { rush: false, gift: false, region: 'north', price: 20 }] },
    result: [0.2, 0.08, 0.4],
    js: `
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

function giftShares(orders) {
  let total = 0;
  const savedOrders = [];
  for (const order of orders) {
    const fee = once(() => courierFee(order.region));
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
  };
}

function giftPostage(): Example {
  const b = new Builder('giftPostage');
  const order = b.uncollect(b.input('orders'));
  const gift = b.yesNo(b.field(order.el, 'gift'));
  const fee = b.call('courierFee', [b.field(order.el, 'region')], { name: 'fee' });
  const total = b.sum(b.collect(order.flow, fee, { name: 'fees' }), { name: 'total' });
  const share = b.merge([[gift.yes, b.binary('/', b.field(order.el, 'price'), total)], [gift.no, 0]]);
  return {
    title: 'A total that may not be wanted gets a loop of its own',
    about:
      'Two lists come out: every order\'s name, and for each gift its price against the total of all the courier fees. ' +
      'The names and the total could share one loop, and the total is only read for a gift. In one loop, every fee would be looked up even when no order is a gift. ' +
      'No test up front can say whether there will be a gift, so the total is not put to one: it gets a loop of its own, and that loop waits in a `once` cell until a gift asks for it. ' +
      'This is the fallback for a list or total that takes work of its own and that the rest of its loop is not sure to want. ' +
      'A total wanted on every step, or one that adds up what the loop works out anyway, stays in the loop as before. ' +
      'On the way here the shares had been given a loop of their own as well, since they read the total. Once the total has left, nothing keeps the names and the shares apart: ' +
      'both are always wanted and neither reads the other, so they go back into one `for`.',
    program: b.finish({ names: b.collect(order.flow, b.field(order.el, 'name')), shares: b.collect(order.flow, share) }),
    inputs: { orders: [{ name: 'kettle', gift: false, region: 'north', price: 30 }, { name: 'scarf', gift: true, region: 'south', price: 5 }, { name: 'lamp', gift: false, region: 'north', price: 45 }] },
    result: { names: ['kettle', 'scarf', 'lamp'], shares: [0, 0.3125, 0] },
    js: `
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

function giftPostage(orders) {
  const total = once(() => {
    let total = 0;
    for (const order of orders) {
      total += courierFee(order.region);
    }
    return total;
  });
  const names = [];
  const shares = [];
  for (const order of orders) {
    names.push(order.name);
    shares.push(order.gift ? order.price / total() : 0);
  }
  return { names, shares };
}
`,
  };
}

function couponLine(): Example {
  const b = new Builder('couponLine');
  const coupon = b.uncollectNullable(b.field(b.input('order'), 'coupon'), { name: 'coupon' });
  const line = b.binary('+', b.binary('+', b.field(coupon.el, 'code'), ': -'), b.field(coupon.el, 'amount'));
  return {
    title: 'A value that may be missing',
    about:
      'An order may or may not have a coupon. A nullable uncollect opens the value that may be missing into an option flow and the value known to be there. ' +
      'What is worked out from that value is only worked out when the coupon is there, and a nullable collect closes the flow again: the line, or `null`. ' +
      'To both, "missing" is JavaScript\'s `null` or `undefined`, so the test is `!= null`. ' +
      'An option flow takes one step at most, so its loop is an `if`. Here all the step does is settle one value, and the `if` is written as `? :`. ' +
      'The value the option flow hands on is the very value that was tested, so the two share one variable.',
    program: b.finish({ line: b.collectNullable(coupon.flow, line) }),
    inputs: { order: { id: 7, coupon: { code: 'SPRING', amount: 5 } } },
    result: 'SPRING: -5',
    js: `
function couponLine(order) {
  const coupon = order.coupon;
  return coupon != null ? coupon.code + ': -' + coupon.amount : null;
}
`,
  };
}

function replyTo(): Example {
  const b = new Builder('replyTo');
  const person = b.uncollect(b.input('people'), { name: 'person' });
  const email = b.uncollectNullable(b.field(person.el, 'email'), { name: 'email' });
  return {
    title: 'Filtering: an iter flow with an option flow inside it',
    about:
      'The addresses of the people who have one. There is no filter node: each person\'s email is opened as an option flow inside the iter flow, ' +
      'and the join makes one flow of the two. That flow takes a step only for a person whose email is there, so the one collect gathers only those. ' +
      'In the code the list is declared outside both, and the push sits inside the `if` inside the `for`.',
    program: b.finish({ addresses: b.collect(b.join(person.flow, email.flow), b.method(email.el, 'toLowerCase')) }),
    inputs: { people: [{ name: 'Ada', email: 'Ada@Example.org' }, { name: 'Bo' }, { name: 'Cy', email: null }, { name: 'Di', email: 'DI@example.org' }] },
    result: ['ada@example.org', 'di@example.org'],
    js: `
function replyTo(people) {
  const addresses = [];
  for (const person of people) {
    const email = person.email;
    if (email != null) {
      addresses.push(email.toLowerCase());
    }
  }
  return addresses;
}
`,
  };
}

function homeCity(): Example {
  const b = new Builder('homeCity');
  const user = b.uncollectNullable(b.input('user'));
  const address = b.uncollectNullable(b.field(user.el, 'address'), { name: 'address' });
  return {
    title: 'An option flow inside an option flow',
    about:
      'The user may be missing, and a user that is there may have no address. Two option flows, one inside the other, joined into one option flow: ' +
      'it takes its step only when both values are there. The nullable collect gives the city, or `null` if either was missing.',
    program: b.finish({ city: b.collectNullable(b.join(user.flow, address.flow), b.field(address.el, 'city')) }),
    inputs: { user: { name: 'Ada', address: { city: 'Lyon' } } },
    result: 'Lyon',
    js: `
function homeCity(user) {
  let city = null;
  if (user != null) {
    const address = user.address;
    if (address != null) {
      city = address.city;
    }
  }
  return city;
}
`,
  };
}

function memberNames(): Example {
  const b = new Builder('memberNames');
  const team = b.uncollectNullable(b.input('team'));
  const member = b.uncollect(b.field(team.el, 'members'), { name: 'member' });
  return {
    title: 'A list inside an option',
    about:
      'The other way round: an iter flow inside an option flow. Joined, they are an iter flow again, so the collect gives a list. ' +
      'With no team it is the empty list: the option flow takes no step, so nothing is ever pushed.',
    program: b.finish({ names: b.collect(b.join(team.flow, member.flow), b.field(member.el, 'name')) }),
    inputs: { team: { members: [{ name: 'Ada' }, { name: 'Bo' }] } },
    result: ['Ada', 'Bo'],
    js: `
function memberNames(team) {
  const names = [];
  if (team != null) {
    for (const member of team.members) {
      names.push(member.name);
    }
  }
  return names;
}
`,
  };
}

function couponPrices(): Example {
  const b = new Builder('couponPrices');
  const coupon = b.uncollectNullable(b.input('coupon'));
  const rate = b.collectNullable(coupon.flow, b.call('couponRate', [b.field(coupon.el, 'code')]), { name: 'rate' });
  const factor = b.binary('-', 1, b.binary('??', rate, 0), { name: 'factor' });
  const order = b.uncollect(b.input('orders'), { name: 'order' });
  return {
    title: 'Work behind an option waits like any other',
    about:
      'The coupon\'s rate is looked up with a call, and only if there is a coupon: the call is in the option flow. ' +
      'The rate is then only used inside the loop over the orders. With no orders nothing needs it, so the whole `? :` goes in the `if` block with the loop, ' +
      'exactly as a value outside any flow would. ' +
      'An option flow with nothing costly in it would not wait: asking whether a value is there is no work, any more than arithmetic is.',
    program: b.finish({ prices: b.collect(order.flow, b.binary('*', b.field(order.el, 'price'), factor)) }),
    inputs: { coupon: { code: 'SPRING' }, orders: [{ price: 40 }, { price: 10 }] },
    result: [30, 7.5],
    js: `
function couponPrices(coupon, orders) {
  const prices = [];
  if (orders.length > 0) {
    const rate = coupon != null ? couponRate(coupon.code) : null;
    const factor = 1 - (rate ?? 0);
    for (const order of orders) {
      prices.push(order.price * factor);
    }
  }
  return prices;
}
`,
  };
}

function tipShares(): Example {
  const b = new Builder('tipShares');
  const order = b.uncollect(b.input('orders'), { name: 'order' });
  const tip = b.uncollectNullable(b.field(order.el, 'tip'), { name: 'tip' });
  const tipped = b.join(order.flow, tip.flow);
  const total = b.sum(b.collect(tipped, tip.el, { name: 'tips' }), { name: 'total' });
  return {
    title: 'A filter that needs its own total',
    about:
      'Each tip as a share of all the tips, for the orders that left one. The total needs every tip before any share can be worked out, so there are two loops, as in the examples further up. ' +
      'The first loop saves each order\'s tip, there or not, and the second loop walks what was saved and asks again whether each one is there. ' +
      '(Saving only the tips that are there, so that the second loop need not ask, would read better. The compiler does not do that yet.)',
    program: b.finish({ shares: b.collect(tipped, b.binary('/', tip.el, total)) }),
    inputs: { orders: [{ id: 1, tip: 2 }, { id: 2 }, { id: 3, tip: 6 }] },
    result: [0.25, 0.75],
    js: `
function tipShares(orders) {
  let total = 0;
  const tips = [];
  for (const order of orders) {
    const tip = order.tip;
    if (tip != null) {
      total += tip;
    }
    tips.push(tip);
  }
  const shares = [];
  for (const tip of tips) {
    if (tip != null) {
      shares.push(tip / total);
    }
  }
  return shares;
}
`,
  };
}

function priceList(): Example {
  const b = new Builder('priceList');
  const item = b.uncollect(b.input('items'), { name: 'item' });
  const price = b.uncollectNullable(b.field(item.el, 'price'), { name: 'price' });
  const every = b.commute(item.flow, price.flow);
  const prices = b.collect(every.inside, price.el, { name: 'prices' });
  return {
    title: 'A loop that stops early: an option flow taken out of an iter flow',
    about:
      'A quote is the price of every item, and there is no quote if any item has no price. ' +
      'Inside the loop over the items, the price is opened into an option flow. The commute takes that option flow out of the loop: ' +
      'outside, it takes its step only if it took one on every step of the loop. Inside it the loop is the same loop, collected as usual. ' +
      'In the code that is a `for` with a `break`. The first item with no price settles the answer, and no item after it is looked at. ' +
      'The `break` is allowed because `prices` is only read where `complete` stayed true, and then the loop ran to its end.',
    program: b.finish({ quote: b.collectNullable(every.outside, prices) }),
    inputs: { items: [{ name: 'kettle', price: 30 }, { name: 'lamp' }, { name: 'scarf', price: 5 }] },
    result: null,
    js: `
function priceList(items) {
  let complete = true;
  const prices = [];
  for (const item of items) {
    const price = item.price;
    if (price == null) {
      complete = false;
      break;
    }
    prices.push(price);
  }
  return complete ? prices : null;
}
`,
  };
}

function stockReport(): Example {
  const b = new Builder('stockReport');
  const item = b.uncollect(b.input('items'), { name: 'item' });
  const price = b.uncollectNullable(b.field(item.el, 'price'), { name: 'price' });
  const every = b.commute(item.flow, price.flow, { name: 'priced' });
  return {
    title: 'The same flow collected whole, beside the loop that stops',
    about:
      'The commute does not use the loop up. Its flow wire is still there, and here it is collected as well: every item\'s name, priced or not. ' +
      'That list must not be cut short, so it does not share a `for` with the `break`. There are two loops: one that runs to the end, and one that may stop. ' +
      'A loop that breaks never shares a `for` with one that has to finish. ' +
      '(The total is a sum, so the second loop keeps a running total instead of a list. `priced` is the name the program gave the commute.)',
    program: b.finish({ names: b.collect(item.flow, b.field(item.el, 'name')), total: b.collectNullable(every.outside, b.sum(b.collect(every.inside, price.el))) }),
    inputs: { items: [{ name: 'kettle', price: 30 }, { name: 'lamp' }, { name: 'scarf', price: 5 }] },
    result: { names: ['kettle', 'lamp', 'scarf'], total: null },
    js: `
function stockReport(items) {
  const names = [];
  for (const item of items) {
    names.push(item.name);
  }
  let priced = true;
  let total = 0;
  for (const item of items) {
    const price = item.price;
    if (price == null) {
      priced = false;
      break;
    }
    total += price;
  }
  const total2 = priced ? total : null;
  return { names, total: total2 };
}
`,
  };
}

function deliveryQuote(): Example {
  const b = new Builder('deliveryQuote');
  const parcel = b.uncollect(b.input('parcels'), { name: 'parcel' });
  const region = b.uncollectNullable(b.field(parcel.el, 'region'), { name: 'region' });
  const every = b.commute(parcel.flow, region.flow);
  const fees = b.collect(every.inside, b.call('courierFee', [region.el]), { name: 'fees' });
  return {
    title: 'Costly work waits until every step is known to pass',
    about:
      'Each parcel\'s fee is looked up with a call, and the fees are only wanted if every parcel has a region. ' +
      'The diagram cannot say that the lookups come before or after the test: the commute is drawn beside the values, not above or below them. ' +
      'So the rule that a node runs only if its value is needed decides. No fee is needed unless every parcel has a region, so no fee is looked up until that is known. ' +
      'The first loop only tests, and saves the regions it saw. The second, inside `if (complete)`, looks up the fees. ' +
      '(With nothing costly in the loop, as in the first example, the two are one loop.)',
    program: b.finish({ quote: b.collectNullable(every.outside, fees) }),
    inputs: { parcels: [{ region: 'north' }, { region: 'south' }] },
    result: [6, 4],
    js: `
function deliveryQuote(parcels) {
  let complete = true;
  const regions = [];
  for (const parcel of parcels) {
    const region = parcel.region;
    if (region == null) {
      complete = false;
      break;
    }
    regions.push(region);
  }
  let quote = null;
  if (complete) {
    const fees = [];
    for (const region of regions) {
      fees.push(courierFee(region));
    }
    quote = fees;
  }
  return quote;
}
`,
  };
}

function fullRows(): Example {
  const b = new Builder('fullRows');
  const row = b.uncollect(b.input('rows'), { name: 'row' });
  const cell = b.uncollect(row.el, { name: 'cell' });
  const there = b.uncollectNullable(cell.el);
  const every = b.commute(cell.flow, there.flow);
  const cells = b.collect(every.inside, there.el, { name: 'cells' });
  return {
    title: 'Keeping the rows with nothing missing',
    about:
      'What the commute hands back is an option flow like any other. Joined into the loop over the rows, it is a filter: a row is kept if every cell in it is there. ' +
      'The inner loop stops at the first gap in a row, and the row is dropped.',
    program: b.finish({ full: b.collect(b.join(row.flow, every.outside), cells) }),
    inputs: { rows: [[1, 2], [3, null, 4], []] },
    result: [[1, 2], []],
    js: `
function fullRows(rows) {
  const full = [];
  for (const row of rows) {
    let complete = true;
    const cells = [];
    for (const cell of row) {
      if (cell == null) {
        complete = false;
        break;
      }
      cells.push(cell);
    }
    if (complete) {
      full.push(cells);
    }
  }
  return full;
}
`,
  };
}

function wholeTable(): Example {
  const b = new Builder('wholeTable');
  const row = b.uncollect(b.input('rows'), { name: 'row' });
  const cell = b.uncollect(row.el, { name: 'cell' });
  const there = b.uncollectNullable(cell.el);
  const rowDone = b.commute(cell.flow, there.flow, { name: 'rowComplete' });
  const cells = b.collect(rowDone.inside, there.el, { name: 'cells' });
  const allDone = b.commute(row.flow, rowDone.outside, { name: 'allComplete' });
  const table = b.collect(allDone.inside, cells, { name: 'table' });
  return {
    title: 'One commute after another: the whole table, or nothing',
    about:
      'Or it can be taken out again. The first commute takes "this cell is there" out of the loop over a row: "this row is complete". ' +
      'The second takes that out of the loop over the rows: "every row is complete". One gap anywhere, and both loops stop. ' +
      'After the outer `break` test, the row is known to be complete, so `table.push(cells)` needs no `if` of its own.',
    program: b.finish({ result: b.collectNullable(allDone.outside, table) }),
    inputs: { rows: [[1, 2], [3], []] },
    result: [[1, 2], [3], []],
    js: `
function wholeTable(rows) {
  let allComplete = true;
  const table = [];
  for (const row of rows) {
    let rowComplete = true;
    const cells = [];
    for (const cell of row) {
      if (cell == null) {
        rowComplete = false;
        break;
      }
      cells.push(cell);
    }
    if (!rowComplete) {
      allComplete = false;
      break;
    }
    table.push(cells);
  }
  return allComplete ? table : null;
}
`,
  };
}

function firstBreak(): Example {
  const b = new Builder('firstBreak');
  const token = b.uncollect(b.input('tokens'), { name: 'token' });
  const kind = b.tagged(token.el, 'kind', ['break', 'other']);
  const stop = b.stop(token.flow, { break: [kind.break.case, kind.break.value] });
  const result = b.merge([[stop.on.break.case, b.field(stop.on.break.values[0], 'spelling')], [stop.done, 'EOF']]);
  return {
    title: 'A stop: the loop ends on a case, and the value of that step leaves with it',
    about:
      'Read tokens up to the first line break and give its spelling, or "EOF" if the tokens run out first. ' +
      'The stop takes the flow and the break case. Below it the break token is no longer a value of one step: it is the token the loop stopped on, ' +
      'and its case wire now means "the loop stopped on a break". The other way out is a new case, `done`: the loop ran to its end. ' +
      'No case from inside the loop is the opposite of stopping (an empty list is done without ever being an `other` token), so `done` is made where the flow closes. ' +
      'The merge is over those two cases. In the code the stop is a `for` with a `break`, and what left the loop is a small record that says which way it ended.',
    program: b.finish({ result }),
    inputs: { tokens: [{ kind: 'other', spelling: 'let' }, { kind: 'break', spelling: '↵' }, { kind: 'other', spelling: 'x' }, { kind: 'break', spelling: ';' }] },
    result: '↵',
    js: `
function firstBreak(tokens) {
  let stopped = { kind: 'done' };
  for (const token of tokens) {
    if (token.kind === 'break') {
      stopped = { kind: 'break', token };
      break;
    } else if (token.kind !== 'other') {
      throw new Error(\`unknown kind: \${token.kind}\`);
    }
  }
  return stopped.kind === 'break' ? stopped.token.spelling : 'EOF';
}
`,
  };
}

function firstBreakOrInvalid(): Example {
  const b = new Builder('firstBreakOrInvalid');
  const token = b.uncollect(b.input('tokens'), { name: 'token' });
  const kind = b.tagged(token.el, 'kind', ['break', 'invalid', 'character']);
  const stop = b.stop(token.flow, { break: [kind.break.case, kind.break.value], invalid: [kind.invalid.case, kind.invalid.value] });
  const characters = b.collectBefore(stop.flow, b.field(kind.character.value, 'text'), { name: 'characters' });
  const ended = b.merge([[stop.on.break.case, 'break'], [stop.on.invalid.case, b.binary('+', 'invalid: ', b.field(stop.on.invalid.values[0], 'text'))], [stop.done, 'complete']], { name: 'ended' });
  return {
    title: 'Two cases to stop on, and the list of what came before',
    about:
      'The same stop with a second case on it: a break or an invalid token ends the loop, whichever comes first. With `done` that makes three ways out, and the merge names each. ' +
      'Beside the stop sits a collect of the steps before it. That list is there whichever way the loop ended: for `a b ↵ c` it is `[a, b]`, and for `a b` it is `[a, b]` too. ' +
      'It may gather the text of a character token although that is a value of one case only: every step before the stop is a character, because any other token stops the loop. ' +
      '(A collect of the steps *through* the stop could not, since the step that stops is not a character.) ' +
      'In the code the push comes after the tests that leave the loop, so it needs no test of its own.',
    program: b.finish({ ended, characters }),
    inputs: { tokens: [{ kind: 'character', text: 'a' }, { kind: 'character', text: 'b' }, { kind: 'invalid', text: '#' }, { kind: 'character', text: 'c' }, { kind: 'break' }] },
    result: { ended: 'invalid: #', characters: ['a', 'b'] },
    js: `
function firstBreakOrInvalid(tokens) {
  let stopped = { kind: 'done' };
  const characters = [];
  for (const token of tokens) {
    if (token.kind === 'break') {
      stopped = { kind: 'break', token };
      break;
    } else if (token.kind === 'invalid') {
      stopped = { kind: 'invalid', token };
      break;
    } else if (token.kind !== 'character') {
      throw new Error(\`unknown kind: \${token.kind}\`);
    }
    characters.push(token.text);
  }
  let ended;
  if (stopped.kind === 'break') {
    ended = 'break';
  } else if (stopped.kind === 'invalid') {
    ended = 'invalid: ' + stopped.token.text;
  } else {
    ended = 'complete';
  }
  return { ended, characters };
}
`,
  };
}

function firstProblem(): Example {
  const b = new Builder('firstProblem');
  const file = b.uncollect(b.input('files'), { name: 'file' });
  const read = b.tagged(file.el, 'kind', ['unreadable', 'ok']);
  const line = b.uncollect(b.field(read.ok.value, 'lines'), { name: 'line' });
  const parsed = b.tagged(line.el, 'kind', ['bad', 'good']);
  const inFile = b.stop(line.flow, { bad: [parsed.bad.case, parsed.bad.value] }, { name: 'lineStop' });
  const values = b.collect(inFile.flow, b.field(parsed.good.value, 'value'), { name: 'values' });
  const files = b.stop(file.flow, { unreadable: [read.unreadable.case, read.unreadable.value], bad: [inFile.on.bad.case, inFile.on.bad.values[0]] }, { name: 'fileStop' });
  const all = b.collect(files.flow, values, { name: 'all' });
  const result = b.merge([
    [files.on.unreadable.case, b.binary('+', 'cannot read ', b.field(files.on.unreadable.values[0], 'name'))],
    [files.on.bad.case, b.binary('+', 'bad line: ', b.field(files.on.bad.values[0], 'text'))],
    [files.done, all],
  ]);
  return {
    title: 'A stop inside a stop: the first problem in file order',
    about:
      'Each file is either unreadable or a list of lines, and each line is good or bad. The answer is the first problem met reading in order, or every file\'s values if there is none. ' +
      'The inner stop ends the lines of one file on a bad line. Its `bad` case is then a case of that file\'s step, like `unreadable` is, ' +
      'so the outer stop takes both: a file that cannot be read, or one with a bad line, ends the files. Whichever comes first in file order wins, ' +
      'with no union packed and unpacked on the way. ' +
      'The ordinary collects (not "before") exist only when their loop was done: a file\'s values are there if no line was bad, and the list of them if no file had a problem.',
    program: b.finish({ result }),
    inputs: {
      files: [
        { kind: 'ok', lines: [{ kind: 'good', value: 1 }, { kind: 'good', value: 2 }] },
        { kind: 'ok', lines: [{ kind: 'good', value: 3 }, { kind: 'bad', text: '4x' }, { kind: 'good', value: 5 }] },
        { kind: 'unreadable', name: 'c.txt' },
      ],
    },
    result: 'bad line: 4x',
    js: `
function firstProblem(files) {
  let fileStop = { kind: 'done' };
  const all = [];
  for (const file of files) {
    let t2;
    if (file.kind === 'unreadable') {
      fileStop = { kind: 'unreadable', file };
      break;
    } else if (file.kind === 'ok') {
      let lineStop = { kind: 'done' };
      const values = [];
      for (const line of file.lines) {
        if (line.kind === 'bad') {
          lineStop = { kind: 'bad', line };
          break;
        } else if (line.kind !== 'good') {
          throw new Error(\`unknown kind: \${line.kind}\`);
        }
        values.push(line.value);
      }
      let t5;
      if (lineStop.kind === 'bad') {
        fileStop = { kind: 'bad', value: lineStop.line };
        break;
      } else {
        t5 = values;
      }
      t2 = t5;
    } else {
      throw new Error(\`unknown kind: \${file.kind}\`);
    }
    all.push(t2);
  }
  let result;
  if (fileStop.kind === 'unreadable') {
    result = 'cannot read ' + fileStop.file.name;
  } else if (fileStop.kind === 'bad') {
    result = 'bad line: ' + fileStop.value.text;
  } else {
    result = all;
  }
  return result;
}
`,
  };
}

export const examples: Example[] = [fahrenheit(), shout(), rectangles(), withTax(), priced(), settled(), squareTable(), tagIndex(), menu(), teamTotals(), budgetShares(), costShares(), invoice(), gridShares(), shipping(), areas(), salesTax(), strokes(), cardFees(), feeShares(), giftShares(), giftPostage(), couponLine(), replyTo(), homeCity(), memberNames(), couponPrices(), tipShares(), priceList(), stockReport(), deliveryQuote(), fullRows(), wholeTable(), firstBreak(), firstBreakOrInvalid(), firstProblem()];
