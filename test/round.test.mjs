import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import harness from '../extensions/pi-harness.ts';
import { captureBaseline, collectGitContext } from '../lib/changes.ts';
import { createReviewer, collectRelatedUnchangedFiles } from '../extensions/pi-reviewer.ts';
import { workspacePath, listRepoFiles } from '../lib/shared.ts';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-round-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const put = (name, text) => writeFileSync(join(cwd, name), text);
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  put('a', '1\n');
  put('b', '2\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  return { git, cwd, put };
}

function events(ext, cwd) {
  const hooks = new Map();
  ext({ on: (n, cb) => hooks.set(n, cb) });
  const send = (n, e = {}) => hooks.get(n)?.(e, { cwd });
  return {
    start: () => send('before_agent_start', { messageType: 'user', prompt: 'make changes' }),
    result: (toolName, input = {}, text = '', isError = false) =>
      send('tool_result', {
        toolName,
        input,
        isError,
        content: [{ type: 'text', text }],
      }),
    settle: (e = {}) => send('agent_before_settle', e),
  };
}

test('read失敗は異なるパスでも3回目だけに追記。元エラーを維持し成功と新依頼でリセット', async t => {
  const { cwd } = fixture(t);
  const f = events(harness, cwd);
  await f.start();
  for (const reset of ['success', 'start']) {
    for (let i = 1; i <= 12; i++) {
      const r = await f.result('read', { path: 'missing' + i }, 'ENOENT', true);
      if (i === 3) {
        assert.equal(r.content[0].text, 'ENOENT');
        assert.match(r.content[1].text, /3回/);
        assert.equal(r.isError, undefined);
      } else assert.equal(r, undefined);
    }
    if (reset === 'success') await f.result('read', { path: 'a' });
    else await f.start();
  }
  assert.equal(await f.result('read', {}, 'ENOENT', true), undefined);
});

test('絶対パスでも編集中のファイル自身は候補にならない', async t => {
  const { cwd, git, put } = fixture(t);
  for (const d of ['左', '右']) {
    mkdirSync(join(cwd, d));
    put(d + '/file name.ts', 'one');
  }
  git('add', '.');
  const abs = join(cwd, '左/file name.ts');
  assert.equal(workspacePath(cwd, abs), '左/file name.ts');
  assert.equal(workspacePath(cwd, '../elsewhere'), '');
  assert.ok(listRepoFiles(cwd).includes('左/file name.ts'));
  assert.deepEqual(collectRelatedUnchangedFiles(cwd, '', new Set([abs])), ['右/file name.ts']);
  const h = events(harness, cwd);
  await h.start();
  const r = await h.result('edit', { path: abs });
  assert.match(r.content[0].text, /右\/file name/);
  assert.doesNotMatch(r.content[0].text, /左\/file name/);
});

test('巨大な出力の先頭、末尾、異なる中間エラーと周辺を保持', async t => {
  const f = events(harness, fixture(t).cwd);
  const text = [
    'BEGIN',
    'noise\n'.repeat(1100),
    'line before',
    'error[E1000]: type',
    'line after',
    'error[E1000]: type\n'.repeat(300),
    'error[E2000]: other',
    'more\n'.repeat(1400),
    'END',
  ].join('\n');
  const r = await f.result('bash', { command: 'cargo test' }, text, true);
  const body = r.content[0].text;
  assert.match(body, /^BEGIN/);
  assert.match(body, /END$/);
  assert.match(body, /line before\nerror\[E1000\]: type\nline after/);
  assert.match(body, /E2000/);
  assert.ok(body.length < 10000);
});

test('開始前のステージ済み・未追跡・編集中ファイルを除外し同じファイルの追加編集だけを含める', t => {
  const { git, cwd, put } = fixture(t);
  put('a', 'preexisting\nkeep\n');
  git('add', 'a');
  put('b', 'leave alone');
  put('日本 語.txt', 'previous\n');
  const before = captureBaseline(cwd);
  const inspect = () => collectGitContext(cwd, '', before);
  assert.equal(inspect().changedFiles, 0);
  put('a', 'preexisting\nnow\n');
  put('日本 語.txt', 'previous\nextra\n');
  const r = inspect();
  assert.equal(r.changedFiles, 2);
  assert.equal(r.changedLines, 3);
  assert.match(r.diff, /\+now/);
  assert.match(r.diff, /\+extra/);
  assert.doesNotMatch(r.diff, /preexisting|previous|leave alone/);
  assert.equal(git('show', ':a'), 'preexisting\nkeep\n');
});

test('作業途中のコミットと残りの未コミット変更を同時に含める', t => {
  const { git, cwd, put } = fixture(t);
  const start = captureBaseline(cwd);
  put('a', 'committed\n');
  git('commit', '-qam', 'inside');
  put('b', 'after\n');
  const r = collectGitContext(cwd, '', start);
  assert.equal(r.changedFiles, 2);
  assert.match(r.diff, /\+committed/);
  assert.match(r.diff, /\+after/);
});

test('変更を戻す操作、削除、ロックファイル、リンク先の取り込みを区別', t => {
  const { git, cwd, put } = fixture(t);
  put('a', 'dirty\n');
  put('untracked', 'first\n');
  const base = captureBaseline(cwd);
  git('restore', 'a');
  rmSync(join(cwd, 'untracked'));
  put('Cargo.lock', 'lock data');
  if (process.platform !== 'win32') symlinkSync(join(cwd, '.git/config'), join(cwd, 'link'));
  const r = collectGitContext(cwd, '', base);
  assert.match(r.diff, /-dirty/);
  assert.match(r.diff, /-first/);
  assert.doesNotMatch(r.diff, /lock data|test@example/);
});

test('Git未初期化や初回コミット前の状態を扱う', t => {
  const { cwd } = fixture(t);
  const inner = join(cwd, 'blank');
  mkdirSync(inner);
  execFileSync('git', ['init', '-q'], { cwd: inner });
  const base = captureBaseline(inner);
  writeFileSync(join(inner, 'one'), 'added');
  assert.equal(collectGitContext(inner, '', base).changedFiles, 1);
  assert.equal(captureBaseline(join(cwd, 'missing')), undefined);
});

test('未編集通知は明示時のみ。既存エントリを保ち1回で終了し実変更時は介入しない', async t => {
  const { cwd, put } = fixture(t);
  put('a', 'existing');
  put('b', 'existing');
  const f = events(
    createReviewer(async () => assert.fail('unexpected review')),
    cwd,
  );
  await f.start();
  assert.equal(await f.settle(), undefined);
  t.after(() => {
    delete process.env.PI_EXPECT_CHANGE;
  });
  process.env.PI_EXPECT_CHANGE = '1';
  await f.start();
  assert.equal(await f.settle({ continue: true }), undefined);
  const note = await f.settle({ entries: [{ type: 'custom' }] });
  assert.equal(note.continue, true);
  assert.equal(note.entries[1].customType, 'harness-no-change');
  assert.equal(await f.settle(), undefined);
  await f.start();
  put('a', 'changed');
  assert.equal(await f.settle(), undefined);
});

test('検証後の追編集で古い結果を区別し再検証で解除', async t => {
  const { cwd, put } = fixture(t);
  let review = '';
  const f = events(
    createReviewer(async p => {
      review = p;
      return '{"verdict":"pass"}';
    }),
    cwd,
  );
  await f.start();
  put('a', 'first');
  await f.result('edit', { path: 'a' });
  await f.result('bash', { command: 'npm test' }, 'first pass');
  put('b', 'later');
  await f.result('write', { path: join(cwd, 'b') });
  await f.settle();
  assert.match(review, /STALE/);
  assert.match(review, /first pass/);
  await f.result('bash', { command: 'npm test' }, 'second pass');
  await f.settle();
  assert.doesNotMatch(review, /STALE/);
  assert.match(review, /second pass/);
});

test('独立レビュー無効化時も明示した未編集の確認は別動作で、非Gitフォルダでも繰り返さない', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'outside-git-'));
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    delete process.env.PI_EXPECT_CHANGE;
    delete process.env.PI_REVIEWER_DISABLE;
  });
  process.env.PI_EXPECT_CHANGE = '1';
  process.env.PI_REVIEWER_DISABLE = '1';
  const f = events(
    createReviewer(async () => assert.fail('review disabled')),
    cwd,
  );
  await f.start();
  await f.result('edit', { path: 'x' }, 'failure', true);
  assert.equal((await f.settle()).continue, true);
  assert.equal(await f.settle(), undefined);
  await f.start();
  await f.result('edit', { path: 'x' });
  assert.equal(await f.settle(), undefined);
});

test('差分集計は実行ディレクトリ配下だけ。絶対・相対パスを混ぜても同じファイルは1件', async t => {
  const { cwd, git, put } = fixture(t);
  mkdirSync(join(cwd, 'sub'));
  put('sub/a', 'before\n');
  git('add', '.');
  git('commit', '-qm', 'subdir');
  const sub = join(cwd, 'sub');
  const b = captureBaseline(sub);
  put('a', 'outside');
  put('sub/a', 'after\n');
  const r = collectGitContext(sub, '', b);
  assert.equal(r.changedFiles, 1);
  assert.match(r.diff, /\+after/);
  assert.doesNotMatch(r.diff, /outside/);
  assert.equal(r.status, 'M a');
});

test('読み込み警告を無効化しても元のエラーはそのまま', async t => {
  process.env.PI_HARNESS_NO_READ_HINT = '1';
  t.after(() => {
    delete process.env.PI_HARNESS_NO_READ_HINT;
  });
  const h = events(harness, fixture(t).cwd);
  await h.start();
  for (let i = 0; i < 5; i++) assert.equal(await h.result('read', { path: 'missing' }, 'error', true), undefined);
});

test('シェルでテスト後に編集した場合と編集後に検証した場合を区別', async t => {
  const { cwd, put } = fixture(t);
  let report;
  const f = events(
    createReviewer(async x => {
      report = x;
      return '{"verdict":"pass"}';
    }),
    cwd,
  );
  await f.start();
  put('a', 'new');
  put('b', 'new');
  await f.result('bash', { command: 'npm test && sed -i s/x/y/ a' }, 'ok');
  await f.settle();
  assert.match(report, /STALE/);
  await f.result('bash', { command: 'sed -i s/y/x/ a && npm test' }, 'ok');
  await f.settle();
  assert.doesNotMatch(report, /STALE/);
});
