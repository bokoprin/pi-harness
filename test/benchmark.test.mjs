import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cases } from '../bench/cases.mjs';
import { summarize } from '../bench/report.mjs';

test('30課題と8分類の件数が一致し、置換でアロー関数を壊さない', () => {
  assert.equal(new Set(cases.map(c => c.id)).size, 30);
  const counts = {};
  for (const c of cases) {
    const type = c.id.replace(/\d+$/, '');
    counts[type] = (counts[type] || 0) + 1;
    if (type === 'bug') assert.match(c.targets['fn.js'], /^export const f = x => /);
    if (type === 'tests') assert.equal(JSON.parse(c.targets['tests.json']).length, 3);
    if (c.targets) for (const key of Object.keys(c.targets)) assert.notEqual(c.targets[key], c.files[key]);
  }
  assert.deepEqual(counts, { read: 4, function: 5, bug: 5, tests: 4, multi: 4, recover: 3, noop: 3, log: 2 });
});
test('計測は同一条件の課題ごとに改善と後退を分け、不完全な比較を拒否', () => {
  const rows = [...'ABC'].flatMap(arm =>
    ['a', 'b'].map((id, i) => ({
      arm,
      id,
      valid: true,
      pass: arm === 'C' ? !!i : !i,
      ms: 10 + 2 * i,
      tokens: 12,
      model: 'test',
      first: false,
      blocked: 0,
      tools: 1,
      repeated: 0,
      falseDone: false,
      noncompliant: false,
      unneeded: 0,
      continuations: 0,
      reviews: [],
    })),
  );
  const run = () => summarize(rows, ['a', 'b']);
  assert.deepEqual(run().vsA, { paired: 2, lost: ['a'], gained: ['b'] });
  assert.equal(run().summary.C.medianMs, 11);
  rows[0].valid = false;
  assert.equal(run().vsA.paired, 1);
  rows[0].model = 'other';
  assert.throws(run, /model/);
  rows.shift();
  assert.throws(run, /Missing/);
});
