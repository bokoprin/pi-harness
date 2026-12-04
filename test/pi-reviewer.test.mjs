import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReviewer, parseReviewVerdict, shouldTriggerReview } from '../extensions/pi-reviewer.ts';

function fixture(runReview, getGit) {
  const handlers = new Map();
  const ext = createReviewer(runReview, getGit);
  ext({ on: (name, fn) => handlers.set(name, fn) });
  return {
    startUser: prompt => handlers.get('before_agent_start')({ messageType: 'user', prompt }),
    startCustom: () => handlers.get('before_agent_start')({ messageType: 'custom' }),
    toolEnd: (toolName, input, text = 'ok') => handlers.get('tool_result')({
      toolName, input, isError: false, content: [{ type: 'text', text }],
    }),
    beforeSettle: (entries = []) => handlers.get('agent_before_settle')({ entries }, { cwd: '/tmp/repo' }),
  };
}

test('小規模変更ではレビューをスキップし、まとまった変更で発火する', () => {
  assert.equal(shouldTriggerReview({ changedFiles: 1, changedLines: 10, touchedCount: 1, reviewCount: 0 }), false);
  assert.equal(shouldTriggerReview({ changedFiles: 2, changedLines: 5, touchedCount: 1, reviewCount: 0 }), true);
  assert.equal(shouldTriggerReview({ changedFiles: 1, changedLines: 30, touchedCount: 1, reviewCount: 0 }), true);
  assert.equal(shouldTriggerReview({ changedFiles: 3, changedLines: 50, touchedCount: 3, reviewCount: 2 }), false);
});

test('verdict=fail なら continue:true で差し戻し、上限2回で停止する', async () => {
  let calls = 0;
  const f = fixture(
    async input => {
      calls++;
      assert.match(input, /実装して/);
      return '{"verdict":"fail","blocking_issues":["CLI の main.rs が未実装"],"non_blocking_issues":[]}';
    },
    () => ({ status: 'M a.ts\nM b.ts', diff: '+line', changedFiles: 2, changedLines: 40 }),
  );
  await f.startUser('実装して');
  await f.toolEnd('write', { path: 'a.ts' });
  await f.toolEnd('bash', { command: 'npm test' }, 'pass');

  const r1 = await f.beforeSettle([]);
  assert.equal(r1?.continue, true);
  assert.equal(r1.entries[0].customType, 'independent-review-log');
  assert.equal(r1.entries[0].data.status, 'fail');
  assert.equal(r1.entries[1].customType, 'independent-review');
  assert.match(r1.entries[1].content, /main\.rs/);

  await f.startCustom();
  const r2 = await f.beforeSettle([]);
  assert.equal(r2?.continue, true);

  await f.startCustom();
  const r3 = await f.beforeSettle([]);
  assert.equal(r3, undefined);
  assert.equal(calls, 2);
});

test('verdict=pass や壊れた JSON・タイムアウトでも結果ログを残して完了する', async () => {
  const f1 = fixture(
    async () => '```json\n{"verdict":"pass","blocking_issues":[],"non_blocking_issues":["nit"]}\n```',
    () => ({ status: 'M a.ts\nM b.ts', diff: '+x', changedFiles: 2, changedLines: 5 }),
  );
  await f1.startUser('修正して');
  const p1 = await f1.beforeSettle([]);
  assert.equal(p1?.continue, undefined);
  assert.equal(p1?.entries[0].customType, 'independent-review-log');
  assert.equal(p1?.entries[0].data.status, 'pass');

  const f2 = fixture(
    async () => 'not-json',
    () => ({ status: 'M a.ts\nM b.ts', diff: '+x', changedFiles: 2, changedLines: 5 }),
  );
  await f2.startUser('修正して');
  const p2 = await f2.beforeSettle([]);
  assert.equal(p2?.continue, undefined);
  assert.equal(p2?.entries[0].data.status, 'parse_error');

  const f3 = fixture(
    async () => null,
    () => ({ status: 'M a.ts\nM b.ts', diff: '+x', changedFiles: 2, changedLines: 5 }),
  );
  await f3.startUser('修正して');
  const p3 = await f3.beforeSettle([]);
  assert.equal(p3?.continue, undefined);
  assert.equal(p3?.entries[0].data.status, 'timeout');
  assert.equal(parseReviewVerdict('broken'), null);
});

import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectGitContext, collectRelatedUnchangedFiles, getHeadCommit } from '../extensions/pi-reviewer.ts';

test('作業途中で git commit されても startCommit..HEAD から差分を取得できる', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-rev-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(dir, 'a.txt'), '1\n');
  writeFileSync(join(dir, 'b.txt'), '1\n');
  git('add', '-A');
  git('commit', '-m', 'init');
  const startCommit = getHeadCommit(dir);

  writeFileSync(join(dir, 'a.txt'), '2\n');
  writeFileSync(join(dir, 'b.txt'), '2\n');
  git('add', '-A');
  git('commit', '-m', 'work');

  const res = collectGitContext(dir, startCommit);
  assert.equal(res.changedFiles, 2);
  assert.match(res.diff, /\+2/);
});


test('collectRelatedUnchangedFiles は変更ファイルと同名・類似の未変更ファイルを返す', () => {
  const all = [
    'src/adapter/aws-lambda/handler.ts',
    'adapters/aws-lambda/src/handler.ts',
    'src/adapter/lambda-edge/handler.ts',
  ];
  const res = collectRelatedUnchangedFiles('/tmp/unused', ' M src/adapter/aws-lambda/handler.ts', new Set(), all);
  assert.deepEqual(res, ['adapters/aws-lambda/src/handler.ts', 'src/adapter/lambda-edge/handler.ts']);
});

test('agent_before_settle は未変更の類似ファイルをレビュアー入力に含める', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-rev-sib-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'src/adapter/aws-lambda'), { recursive: true });
  mkdirSync(join(dir, 'adapters/aws-lambda/src'), { recursive: true });
  writeFileSync(join(dir, 'src/adapter/aws-lambda/handler.ts'), '1\n');
  writeFileSync(join(dir, 'adapters/aws-lambda/src/handler.ts'), '1\n');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('add', '-A');
  git('commit', '-m', 'init');

  let capturedPrompt = '';
  const handlers = new Map();
  const ext = createReviewer(
    async prompt => {
      capturedPrompt = prompt;
      return '{"verdict":"pass","blocking_issues":[],"non_blocking_issues":[]}';
    },
    () => ({ status: ' M src/adapter/aws-lambda/handler.ts', diff: '+2', changedFiles: 2, changedLines: 10 }),
  );
  ext({ on: (name, fn) => handlers.set(name, fn) });
  await handlers.get('before_agent_start')({ messageType: 'user', prompt: 'fix' }, { cwd: dir });
  await handlers.get('agent_before_settle')({ entries: [] }, { cwd: dir });
  assert.match(capturedPrompt, /# Potentially Related Unchanged Files/);
  assert.match(capturedPrompt, /adapters\/aws-lambda\/src\/handler\.ts/);
});
