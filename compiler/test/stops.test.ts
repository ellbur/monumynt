// Stops: a flow ended early on a case (plans/early-termination.md). The cases the examples do not cover.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Builder, check, compileDetails, interpret, interpretIL, lower, toIL, type Program } from '../src/index.js';
import { run } from '../src/run.js';

/** The functions the programs here call, each writing down that it ran. */
const calls = (log: string[]) => ({
  lookup: (x: any) => (log.push(`lookup ${JSON.stringify(x)}`), typeof x === 'number' ? x * 10 : `<${x?.text ?? x}>`),
  describe: (x: any) => (log.push(`describe ${JSON.stringify(x)}`), `d:${JSON.stringify(x)}`),
  isBad: (x: any) => (log.push(`isBad ${JSON.stringify(x)}`), x < 0),
});

/**
 * Compiled code must be exactly `js`. On each of `inputs` it must agree with
 * both interpreters (and with the intermediate language as the back end
 * rewrote it), and must make exactly the calls the program's meaning needs:
 * each one once, and none that the interpreter did not make.
 */
function expect(program: Program, inputs: Array<Record<string, any>>, js: string) {
  assert.deepEqual(check(program), []);
  const details = compileDetails(program);
  assert.equal(details.source.trim(), js.trim());
  assert.deepEqual(details.eager, []);
  assert.deepEqual(details.twice, []);
  for (const input of inputs) {
    const needed: string[] = [], ran: string[] = [], il: string[] = [];
    const meaning = interpret(program, input, calls(needed));
    assert.deepEqual(interpretIL(toIL(program), input, calls(il)), meaning);
    assert.deepEqual(il.sort(), [...new Set(needed)].sort());
    assert.deepEqual(interpretIL(lower(program).fn, input, calls([])), meaning);
    assert.deepEqual(run(program, input, calls(ran)), program.outputs.length === 1 ? meaning[program.outputs[0].name] : meaning);
    assert.deepEqual(ran.sort(), [...new Set(needed)].sort());
  }
}

const T = (kind: string, text = kind) => ({ kind, text });
const tokenLists = [[], [T('char', 'a'), T('char', 'b'), T('break'), T('char', 'c'), T('invalid')], [T('char', 'a'), T('invalid', '?'), T('break')], [T('char', 'a')], [T('break')]];

test('a stop on one case: the loop leaves with the value, or finishes and is done', () => {
  const b = new Builder('firstNegative');
  const n = b.uncollect(b.input('numbers'), { name: 'n' });
  const neg = b.yesNo(b.binary('<', n.el, 0));
  const stop = b.stop(n.flow, { negative: [neg.yes, n.el] });
  expect(b.finish({ result: b.merge([[stop.on.negative.case, stop.on.negative.values[0]], [stop.done, null]]) }), [{ numbers: [] }, { numbers: [1, 2] }, { numbers: [1, -2, 3, -4] }],
    `
function firstNegative(numbers) {
  let stopped = { kind: 'done' };
  for (const n of numbers) {
    if (n < 0) {
      stopped = { kind: 'negative', n };
      break;
    }
  }
  return stopped.kind === 'negative' ? stopped.n : null;
}
`,
  );
});

test('two stopping cases on one stop, and the list of what came before', () => {
  const b = new Builder('firstBreakOrInvalid');
  const token = b.uncollect(b.input('tokens'), { name: 'token' });
  const s = b.tagged(token.el, 'kind', ['break', 'invalid', 'char']);
  const stop = b.stop(token.flow, { break: [s.break.case, s.break.value], invalid: [s.invalid.case, s.invalid.value] });
  const chars = b.collectBefore(stop.flow, b.field(s.char.value, 'text'), { name: 'characters' });
  const ended = b.merge([[stop.on.break.case, 'break'], [stop.on.invalid.case, b.field(stop.on.invalid.values[0], 'text')], [stop.done, 'complete']]);
  expect(b.finish({ ended, characters: chars }), tokenLists.map((tokens) => ({ tokens })),
    `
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
    } else if (token.kind !== 'char') {
      throw new Error(\`unknown kind: \${token.kind}\`);
    }
    characters.push(token.text);
  }
  let ended;
  if (stopped.kind === 'break') {
    ended = 'break';
  } else if (stopped.kind === 'invalid') {
    ended = stopped.token.text;
  } else {
    ended = 'complete';
  }
  return { ended, characters };
}
`,
  );
});

test('a list of every step beside a stop: two loops, since one of them has to finish', () => {
  const b = new Builder('besideFull');
  const token = b.uncollect(b.input('tokens'), { name: 'token' });
  const s = b.tagged(token.el, 'kind', ['break', 'invalid', 'char']);
  const stop = b.stop(token.flow, { break: [s.break.case] });
  const kinds = b.collect(token.flow, b.field(token.el, 'kind'), { name: 'kinds' });
  const count = b.sum(b.collect(token.flow, 1));
  const texts = b.collectThrough(stop.flow, b.field(token.el, 'text'));
  expect(b.finish({ kinds, count, texts, ended: b.merge([[stop.on.break.case, true], [stop.done, false]]) }), tokenLists.map((tokens) => ({ tokens })),
    `
function besideFull(tokens) {
  const kinds = [];
  let count = 0;
  for (const token of tokens) {
    kinds.push(token.kind);
    count += 1;
  }
  let stopped = { kind: 'done' };
  const texts = [];
  for (const token of tokens) {
    texts.push(token.text);
    if (token.kind === 'break') {
      stopped = { kind: 'break' };
      break;
    } else if (token.kind !== 'invalid' && token.kind !== 'char') {
      throw new Error(\`unknown kind: \${token.kind}\`);
    }
  }
  const ended = stopped.kind === 'break' ? true : false;
  return { kinds, count, texts, ended };
}
`,
  );
});

test('costly work beside a stop is done only where it is needed', () => {
  const b = new Builder('costly');
  const n = b.uncollect(b.input('numbers'), { name: 'n' });
  const bad = b.yesNo(b.call('isBad', [n.el]));
  const stop = b.stop(n.flow, { bad: [bad.yes, b.call('describe', [n.el])] });
  const looked = b.collectBefore(stop.flow, b.call('lookup', [n.el]), { name: 'looked' });
  const flag = b.yesNo(b.input('wanted'));
  const result = b.merge([[stop.on.bad.case, stop.on.bad.values[0]], [stop.done, b.merge([[flag.yes, looked], [flag.no, null]])]]);
  expect(b.finish({ result }), [{ numbers: [], wanted: true }, { numbers: [1, 2], wanted: true }, { numbers: [1, 2], wanted: false }, { numbers: [1, -2, 3, -4], wanted: true }],
    `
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

function costly(numbers, wanted) {
  let stopped = { kind: 'done' };
  const ns = [];
  for (const n of numbers) {
    if (isBad(n)) {
      stopped = { kind: 'bad', value: describe(n) };
      break;
    }
    ns.push(n);
  }
  const looked = once(() => {
    const looked = [];
    for (const n of ns) {
      looked.push(lookup(n));
    }
    return looked;
  });
  return stopped.kind === 'bad' ? stopped.value : wanted ? looked() : null;
}
`,
  );
});

test('a value that leaves with the stop is worked out only if it is read', () => {
  const b = new Builder('costly2');
  const n = b.uncollect(b.input('numbers'), { name: 'n' });
  const bad = b.yesNo(b.binary('<', n.el, 0));
  const stop = b.stop(n.flow, { bad: [bad.yes, b.call('describe', [n.el])] });
  const flag = b.yesNo(b.input('wanted'), { within: stop.on.bad.case });
  const result = b.merge([[stop.on.bad.case, b.merge([[flag.yes, stop.on.bad.values[0]], [flag.no, 'bad']])], [stop.done, 'fine']]);
  expect(b.finish({ result }), [{ numbers: [], wanted: true }, { numbers: [1, -2], wanted: true }, { numbers: [1, -2], wanted: false }],
    `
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

function costly2(numbers, wanted) {
  let stopped = { kind: 'done' };
  for (const n of numbers) {
    const t1 = once(() => describe(n));
    if (n < 0) {
      stopped = { kind: 'bad', value: t1 };
      break;
    }
  }
  return stopped.kind === 'bad' ? (wanted ? stopped.value() : 'bad') : 'fine';
}
`,
  );
});

test('a stop inside another loop stops only its own loop', () => {
  const b = new Builder('rowStops');
  const row = b.uncollect(b.input('rows'), { name: 'row' });
  const n = b.uncollect(row.el, { name: 'n' });
  const neg = b.yesNo(b.binary('<', n.el, 0));
  const stop = b.stop(n.flow, { negative: [neg.yes, n.el] });
  const before = b.collectBefore(stop.flow, n.el);
  const first = b.merge([[stop.on.negative.case, stop.on.negative.values[0]], [stop.done, 0]]);
  expect(b.finish({ result: b.collect(row.flow, b.object({ first, before })) }), [{ rows: [] }, { rows: [[1, -2, 3], [], [4, 5], [-1]] }],
    `
function rowStops(rows) {
  const result = [];
  for (const row of rows) {
    let stopped = { kind: 'done' };
    const list = [];
    for (const n of row) {
      if (n < 0) {
        stopped = { kind: 'negative', n };
        break;
      }
      list.push(n);
    }
    result.push({ first: stopped.kind === 'negative' ? stopped.n : 0, before: list });
  }
  return result;
}
`,
  );
});

test('two stops in series: the second is asked only on steps the first let through', () => {
  const b = new Builder('series');
  const n = b.uncollect(b.input('numbers'), { name: 'n' });
  const neg = b.yesNo(b.binary('<', n.el, 0));
  const big = b.yesNo(b.binary('>', n.el, 100));
  const s1 = b.stop(n.flow, { negative: [neg.yes, n.el] });
  const s2 = b.stop(s1.flow, { big: [big.yes, n.el] });
  const list = b.collect(s2.flow, n.el);
  const inner = b.merge([[s2.on.big.case, b.binary('+', 'big ', s2.on.big.values[0])], [s2.done, list]]);
  expect(b.finish({ result: b.merge([[s1.on.negative.case, b.binary('+', 'negative ', s1.on.negative.values[0])], [s1.done, inner]]) }), [{ numbers: [] }, { numbers: [1, 2] }, { numbers: [1, 200, -3] }, { numbers: [1, 200, 3] }],
    `
function series(numbers) {
  let stopped = { kind: 'done' };
  for (const n of numbers) {
    if (n < 0) {
      stopped = { kind: 'negative', n };
      break;
    }
  }
  let result;
  if (stopped.kind === 'negative') {
    result = 'negative ' + stopped.n;
  } else {
    let stopped2 = { kind: 'done' };
    const list = [];
    for (const n of numbers) {
      if (n > 100) {
        stopped2 = { kind: 'big', n };
        break;
      }
      list.push(n);
    }
    result = stopped2.kind === 'big' ? 'big ' + stopped2.n : list;
  }
  return result;
}
`,
  );
});

test('several cases on one stop: on the same step the first one written wins', () => {
  const b = new Builder('joint');
  const n = b.uncollect(b.input('numbers'), { name: 'n' });
  const neg = b.yesNo(b.binary('<', n.el, 0));
  const odd = b.yesNo(b.binary('%', n.el, 2));
  const s = b.stop(n.flow, { odd: [odd.yes, n.el], negative: [neg.yes, n.el] });
  const before = b.collectBefore(s.flow, n.el);
  expect(b.finish({ before, result: b.merge([[s.on.negative.case, 'negative'], [s.on.odd.case, 'odd'], [s.done, 'done']]) }), [{ numbers: [] }, { numbers: [2, 4] }, { numbers: [2, -3, 3] }, { numbers: [2, -4, 3] }, { numbers: [2, 3, -4] }],
    `
function joint(numbers) {
  let stopped = { kind: 'done' };
  const before = [];
  for (const n of numbers) {
    if (n % 2) {
      stopped = { kind: 'odd', n };
      break;
    } else if (n < 0) {
      stopped = { kind: 'negative', n };
      break;
    }
    before.push(n);
  }
  let result;
  if (stopped.kind === 'odd') {
    result = 'odd';
  } else if (stopped.kind === 'negative') {
    result = 'negative';
  } else {
    result = 'done';
  }
  return { before, result };
}
`,
  );
});

test("a stop that takes an inner stop's case: the first problem in file order", () => {
  // first problem in file order: a bad line stops the lines of one file; a file that cannot be read, or one with a bad line, stops the files
  const b = new Builder('firstProblem');
  const file = b.uncollect(b.input('files'), { name: 'file' });
  const read = b.tagged(file.el, 'kind', ['unreadable', 'ok']);
  const line = b.uncollect(b.field(read.ok.value, 'lines'), { name: 'line' });
  const parsed = b.tagged(line.el, 'kind', ['bad', 'good']);
  const inFile = b.stop(line.flow, { bad: [parsed.bad.case, parsed.bad.value] });
  const values = b.collect(inFile.flow, b.field(parsed.good.value, 'value'));
  const files = b.stop(file.flow, { read: [read.unreadable.case, read.unreadable.value], bad: [inFile.on.bad.case, inFile.on.bad.values[0]] });
  // per file, on a step that did not stop: readable, and every line good
  const all = b.collect(files.flow, values);
  expect(b.finish({ result: b.merge([[files.on.read.case, b.field(files.on.read.values[0], 'name')], [files.on.bad.case, b.field(files.on.bad.values[0], 'text')], [files.done, all]]) }),
    [{ files: [] },
     { files: [{ kind: 'ok', lines: [{ kind: 'good', value: 1 }] }, { kind: 'ok', lines: [] }] },
     { files: [{ kind: 'ok', lines: [{ kind: 'good', value: 1 }, { kind: 'bad', text: 'x' }] }, { kind: 'ok', lines: [] }, { kind: 'unreadable', name: 'f3' }] },
     { files: [{ kind: 'ok', lines: [{ kind: 'good', value: 1 }] }, { kind: 'unreadable', name: 'f2' }, { kind: 'ok', lines: [{ kind: 'bad', text: 'y' }] }] }],
    `
function firstProblem(files) {
  let stopped = { kind: 'done' };
  const list = [];
  for (const file of files) {
    let t2;
    if (file.kind === 'unreadable') {
      stopped = { kind: 'read', file };
      break;
    } else if (file.kind === 'ok') {
      let stopped2 = { kind: 'done' };
      const list2 = [];
      for (const line of file.lines) {
        if (line.kind === 'bad') {
          stopped2 = { kind: 'bad', line };
          break;
        } else if (line.kind !== 'good') {
          throw new Error(\`unknown kind: \${line.kind}\`);
        }
        list2.push(line.value);
      }
      let t5;
      if (stopped2.kind === 'bad') {
        stopped = { kind: 'bad', value: stopped2.line };
        break;
      } else {
        t5 = list2;
      }
      t2 = t5;
    } else {
      throw new Error(\`unknown kind: \${file.kind}\`);
    }
    list.push(t2);
  }
  let result;
  if (stopped.kind === 'read') {
    result = stopped.file.name;
  } else if (stopped.kind === 'bad') {
    result = stopped.value.text;
  } else {
    result = list;
  }
  return result;
}
`,
  );
});

test('a loop that needs its own result, with a stop inside each step', () => {
  const b = new Builder('shares');
  const row = b.uncollect(b.input('rows'), { name: 'row' });
  const n = b.uncollect(row.el, { name: 'n' });
  const neg = b.yesNo(b.binary('<', n.el, 0));
  const stop = b.stop(n.flow, { negative: [neg.yes] });
  const count = b.field(b.collectBefore(stop.flow, n.el, { name: 'good' }), 'length', { name: 'count' });
  const total = b.sum(b.collect(row.flow, count), { name: 'total' });
  expect(b.finish({ result: b.collect(row.flow, b.binary('/', count, total)) }), [{ rows: [] }, { rows: [[1, -2, 3], [4, 5], [-1], [7]] }],
    `
function shares(rows) {
  const list = [];
  let total = 0;
  for (const row of rows) {
    let stopped = { kind: 'done' };
    const good = [];
    for (const n of row) {
      if (n < 0) {
        stopped = { kind: 'negative' };
        break;
      }
      good.push(n);
    }
    const count = good.length;
    list.push(count);
    total += count;
  }
  const result = [];
  for (const count of list) {
    result.push(count / total);
  }
  return result;
}
`,
  );
});

test('a stop and a commute on one flow are two loops', () => {
  const b = new Builder('both');
  const line = b.uncollect(b.input('lines'), { name: 'line' });
  const number = b.uncollectNullable(b.field(line.el, 'number'), { name: 'number' });
  const every = b.commute(line.flow, number.flow);
  const end = b.yesNo(b.field(line.el, 'end'));
  const stop = b.stop(line.flow, { end: [end.yes, line.el] });
  expect(b.finish({ numbers: b.collectNullable(every.outside, b.collect(every.inside, number.el)), upTo: b.collectThrough(stop.flow, b.field(line.el, 'text')) }),
    [{ lines: [] }, { lines: [{ number: 1, text: 'a' }, { number: 2, text: 'b', end: true }, { text: 'c' }] }, { lines: [{ number: 1, text: 'a' }, { text: 'b' }, { number: 2, text: 'c', end: true }] }],
    `
function both(lines) {
  let complete = true;
  const list = [];
  for (const line of lines) {
    const number = line.number;
    if (number == null) {
      complete = false;
      break;
    }
    list.push(number);
  }
  const numbers = complete ? list : null;
  let stopped = { kind: 'done' };
  const upTo = [];
  for (const line of lines) {
    upTo.push(line.text);
    if (line.end) {
      stopped = { kind: 'end', line };
      break;
    }
  }
  return { numbers, upTo };
}
`,
  );
});

test('only the list before the stop is read: the stop is still tested', () => {
  const b = new Builder('untilBlank');
  const line = b.uncollect(b.input('lines'), { name: 'line' });
  const blank = b.yesNo(b.binary('===', line.el, ''));
  const stop = b.stop(line.flow, { blank: [blank.yes] });
  expect(b.finish({ header: b.collectBefore(stop.flow, b.call('lookup', [line.el])) }), [{ lines: [] }, { lines: ['a', 'b', '', 'c'] }],
    `
function untilBlank(lines) {
  let stopped = { kind: 'done' };
  const header = [];
  for (const line of lines) {
    if (line === '') {
      stopped = { kind: 'blank' };
      break;
    }
    header.push(lookup(line));
  }
  return header;
}
`,
  );
});
