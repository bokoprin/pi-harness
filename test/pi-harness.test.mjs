import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import harness, {
  buildRepoOverview,
  commandKey,
  extractTimeoutSeconds,
  findSiblingFiles,
  isFileEditBash,
  isPassingTestOutput,
  isVerifyCommand,
} from '../extensions/pi-harness.ts';

function fixture() {
  const handlers = new Map();
  harness({ on: (name, fn) => handlers.set(name, fn) });
  const ctx = { ui: { confirm: async () => true } };
  return {
    start: () => handlers.get('agent_start')({}),
    call: (toolName, input = {}) => handlers.get('tool_call')({ toolName, input }, ctx),
    result: (command, text, isError = false) => handlers.get('tool_result')({
      toolName: 'bash', input: { command }, isError, content: [{ type: 'text', text }],
    }),
  };
}

const textOf = result => result.content[0].text;

test('終了コード0でも Rust/Cargo の失敗を isError として返す', async () => {
  const { result } = fixture();
  const cases = [
    'test result: FAILED. 1 passed; 1 failed',
    'error[E0308]: mismatched types',
    'error: could not compile `app` (lib) due to 1 previous error',
    "thread 'main' panicked at src/lib.rs:1:1",
    '/bin/bash: line 1: cargo: command not found',
    'Command timed out after 600 seconds',
  ];
  for (const text of cases) {
    const out = await result('cargo test 2>&1 | tail -50', text);
    assert.equal(out.isError, true, text);
    assert.match(textOf(out), /原因を確認してください/);
  }
});

test('警告のみ・成功出力は失敗扱いにしない', async () => {
  const { result } = fixture();
  assert.equal(await result('cargo build', 'warning: unused import: `Stream`\ntest result: ok. 5 passed; 0 failed'), undefined);
});

test('末尾パイプ違いでも同一コマンドの同一失敗が3回続くと警告し、編集で解除する', async () => {
  const { result } = fixture();
  const fail = 'error[E0308]: mismatched types';
  await result('cargo check 2>&1 | tail -50', fail);
  await result('cargo check 2>&1 | tail -80', fail);
  const third = await result('cargo check 2>&1 | grep error', fail);
  assert.match(textOf(third), /HARNESS WARNING/);
  const edited = await result("python3 - <<'EOF'\nprint(1)\nEOF", fail);
  assert.doesNotMatch(edited?.content?.[0]?.text ?? '', /HARNESS WARNING/);
  const after = await result('cargo check 2>&1 | tail -50', fail);
  assert.doesNotMatch(textOf(after), /HARNESS WARNING/);
});

test('python3 -m pytest や | tee はファイル編集と誤判定せず停滞警告を出す', async () => {
  assert.equal(isFileEditBash('python3 -m pytest -q'), false);
  assert.equal(isFileEditBash('python3 -m unittest'), false);
  assert.equal(isFileEditBash('cargo test 2>&1 | tee /tmp/out.log'), false);
  assert.equal(isFileEditBash("python3 - <<'EOF'\nprint(1)\nEOF"), true);
  assert.equal(isFileEditBash('echo hi | tee out.txt'), true);

  const { result } = fixture();
  const fail = 'FAILED tests/a.py::test_x - assert 1 == 2';
  await result('python3 -m pytest -q', fail);
  await result('python3 -m pytest -q', fail);
  const third = await result('python3 -m pytest -q', fail);
  assert.match(textOf(third), /HARNESS WARNING/);
});

test('600秒タイムアウトには切り分けのヒントを付ける', async () => {
  const { result } = fixture();
  const out = await result('cargo test', 'Command timed out after 600 seconds', true);
  assert.match(textOf(out), /HARNESS HINT/);
});

test('コマンドキーは表示用パイプを無視する', () => {
  assert.equal(commandKey('cargo test 2>&1 | tail -50'), commandKey('cargo test 2>&1 | grep FAILED | head'));
});

test('grep・awk・cat などの閲覧コマンドは失敗文字列を表示しても失敗扱いにしない', async () => {
  const { result } = fixture();
  for (const command of ['grep "test result:" /tmp/t.txt', "awk '/FAILED/' /tmp/t.txt", 'cat /tmp/t.txt', 'git status --porcelain']) {
    const out = await result(command, 'test result: FAILED. 3 passed; 3 failed\nerror[E0308]: x');
    assert.ok(!out || out.isError !== true, command);
  }
});

test('クォート内のパイプやコマンド名で検証コマンドやtimeoutを誤判定しない', () => {
  assert.equal(isVerifyCommand('grep "foo | cargo test" /tmp/log.txt'), false);
  assert.equal(isVerifyCommand('echo "a && npm test"'), false);
  assert.equal(extractTimeoutSeconds('timeout 5 curl http://example.com && cargo test'), null);
  assert.equal(extractTimeoutSeconds('cd /app && timeout 120 cargo test'), 120);
});

test('リダイレクトや終了コード表示が違っても同じ cargo test の同一失敗を停滞とみなす', async () => {
  const { result } = fixture();
  const fail = 'test result: FAILED. 3 passed; 3 failed';
  await result('cargo test --workspace > /tmp/a.txt 2>&1; echo exit=$?', fail);
  await result('cargo test --workspace 2>&1 | tail -30', fail);
  const third = await result('cargo test --workspace > /tmp/b.txt 2>&1; echo "code=$?"', fail);
  assert.match(textOf(third), /HARNESS WARNING/);
});

test('Node・Python・pytest・終了コード表示の失敗も検知し、成功は検知しない', async () => {
  const { result } = fixture();
  const failures = [
    ['npm test 2>&1 | tail -50', 'ℹ tests 4\nℹ fail 2\nℹ cancelled 0'],
    ['node --test', '✖ failing tests:\n'],
    ['python3 -m unittest 2>&1 | tail -20', 'FAIL: test_clamp (test_stats.StatsTest)\n'],
    ['python3 -m unittest', 'FAILED (failures=1, errors=1)'],
    ['pytest -q', '=========== 2 failed, 3 passed in 0.1s ==========='],
    ['cargo test > /tmp/t.txt 2>&1; echo exit=$?', 'exit=101'],
  ];
  for (const [command, text] of failures) {
    const out = await result(command, text);
    assert.equal(out?.isError, true, command + ' / ' + text);
  }
  for (const [command, text] of [
    ['npm test', 'ℹ tests 4\nℹ pass 4\nℹ fail 0'],
    ['python3 -m unittest', 'Ran 4 tests in 0.000s\n\nOK'],
    ['cargo test > /tmp/t.txt 2>&1; echo exit=$?', 'exit=0'],
  ]) assert.equal(await result(command, text), undefined, command);
});

test('他言語テストでも成功出力内の異常系ログ（Error:/not found）で誤検知しない', async () => {
  const { result } = fixture();
  const passingCases = [
    ['npm test', 'Error: invalid token (expected)\nℹ tests 4\nℹ pass 4\nℹ fail 0'],
    ['pytest -q', 'tests/test_api.py: resource not found\n========== 5 passed in 0.2s =========='],
    ['python3 -m unittest', 'Exception: expected error\nRan 3 tests in 0.01s\n\nOK'],
    ['go test ./...', 'Error: mock not found\nok  \tgithub.com/example/pkg\t0.12s'],
  ];
  for (const [command, text] of passingCases) {
    assert.equal(isPassingTestOutput(text), true, command);
    assert.equal(await result(command, text), undefined, command);
  }
});

test('write/edit で -1 や空の不正パスをブロックする', async () => {
  const { call } = fixture();
  const bad1 = await call('write', { path: '-1', content: 'x' });
  assert.equal(bad1?.block, true);
  const bad2 = await call('edit', { path: '   ', edits: [] });
  assert.equal(bad2?.block, true);
  assert.equal(await call('write', { path: 'crates/cli/src/main.rs', content: 'fn main() {}' }), undefined);
});

test('同一ファイルへの丸ごと write が3回連続すると差分編集を促すヒントを付ける', async () => {
  const handlers = new Map();
  harness({ on: (name, fn) => handlers.set(name, fn) });
  const writeRes = path => handlers.get('tool_result')({
    toolName: 'write', input: { path, content: 'fn main() {}' }, isError: false,
    content: [{ type: 'text', text: `Successfully wrote to ${path}` }],
  });
  assert.equal(await writeRes('crates/core/tests/core_tests.rs'), undefined);
  assert.equal(await writeRes('crates/core/tests/core_tests.rs'), undefined);
  const third = await writeRes('crates/core/tests/core_tests.rs');
  assert.match(textOf(third), /丸ごと write が 3 回目/);
});

test('編集を挟んでも同じエラーが3回解消されないと変更ファイル一覧付きヒントを出し、成功でリセットする', async () => {
  const handlers = new Map();
  harness({ on: (name, fn) => handlers.set(name, fn) });
  const editRes = path => handlers.get('tool_result')({
    toolName: 'edit', input: { path, edits: [] }, isError: false,
    content: [{ type: 'text', text: 'ok' }],
  });
  const testErr = line => handlers.get('tool_result')({
    toolName: 'bash', input: { command: 'cargo test --workspace' }, isError: true,
    content: [{ type: 'text', text: `error[E0308]: mismatched types\n --> src/lib.rs:${line}:5` }],
  });
  await editRes('crates/core/tests/core_tests.rs');
  await testErr(10);
  await editRes('crates/cli/tests/cli_tests.rs');
  await testErr(14);
  await editRes('crates/core/tests/core_tests.rs');
  const third = await testErr(18);
  assert.match(textOf(third), /編集を挟んでも同じエラーが 3 回解消されていません/);
  assert.match(textOf(third), /core_tests\.rs.*cli_tests\.rs/);
  await handlers.get('tool_result')({
    toolName: 'bash', input: { command: 'cargo test --workspace' }, isError: false,
    content: [{ type: 'text', text: 'test result: ok. 10 passed; 0 failed' }],
  });
  assert.equal(await testErr(20), undefined);
});

test('パス中の .cargo や export PATH では検証コマンドと誤判定しない', async () => {
  const { result } = fixture();
  const out = await result('cd ~/.cargo/registry/src/egui/src && grep -n foo bar', 'grep: bar: No such file or directory');
  assert.ok(!out || out.isError !== true);
  const out2 = await result('export PATH=$HOME/.cargo/bin:$PATH && ls /nonexistent', 'ls: cannot access: No such file or directory');
  assert.ok(!out2 || out2.isError !== true);
});

test('テスト成功時に出力内の error: 文字列があっても失敗扱いにしない', async () => {
  const { result } = fixture();
  const text = 'error: unrecognized arguments for serve: --bogus\ntest result: ok. 5 passed; 0 failed; 0 ignored';
  assert.equal(await result('cargo test --workspace', text), undefined);
});

test('venv の python.exe -m pytest やラッパー付き cargo は検証コマンドとして失敗を検知する', async () => {
  const { result } = fixture();
  const a = await result('cd /mnt/c/app && ./.venv2/Scripts/python.exe -m pytest -q 2>&1 | tail -5', 'FAILED tests/a.py::test_x - assert 1 == 2');
  assert.equal(a?.isError, true);
  const b = await result("cd /mnt/c/app/rust && export CARGO_HOME='C:\\Users\\x\\.cargo' && timeout 900 cargo test", 'error[E0308]: mismatched types');
  assert.equal(b?.isError, true);
});

test('timeout 指定コマンドがパイプ越しにサイレント打ち切りされたら isError:true にする', async () => {
  const handlers = new Map();
  harness({ on: (name, fn) => handlers.set(name, fn) });
  const runBash = (command, text, durationMs) => handlers.get('tool_result')({
    toolName: 'bash', input: { command }, isError: false, durationMs,
    content: [{ type: 'text', text }],
  });
  const hung = await runBash('timeout 580 cargo test word:: 2>&1 | grep -E "FAILED"', '(no output)', 585_000);
  assert.equal(hung?.isError, true);
  assert.match(textOf(hung), /timeout 580秒で途中打ち切り/);

  assert.equal(await runBash('timeout 580 cargo test word:: 2>&1 | tail -5', 'ok', 5_000), undefined);
  assert.equal(await runBash('timeout 580 cargo test word::', 'test result: ok. 5 passed; 0 failed', 580_000), undefined);
});

test('buildRepoOverview は深さ2階層のファイル集計とワークスペース情報を返す', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-ov-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'adapters/*'\n");
  const ov = buildRepoOverview(dir, [
    'package.json',
    'src/adapter/aws-lambda/handler.ts',
    'src/adapter/lambda-edge/handler.ts',
    'adapters/aws-lambda/src/handler.ts',
  ]);
  assert.match(ov, /\[HARNESS REPO OVERVIEW\] \(4 tracked files\)/);
  assert.match(ov, /src\/adapter\/ \(2 files\)/);
  assert.match(ov, /adapters\/aws-lambda\/ \(1 file\)/);
  assert.match(ov, /pnpm-workspace:/);
  assert.equal(buildRepoOverview(dir, []), '');
});

test('findSiblingFiles は同名・類似パスの未変更実装ファイルを優先し、テストや汎用名は抑える', () => {
  const all = [
    'src/adapter/aws-lambda/handler.ts',
    'src/adapter/aws-lambda/handler.test.ts',
    'adapters/aws-lambda/src/handler.ts',
    'src/adapter/lambda-edge/handler.ts',
    'adapters/lambda-edge/src/handler.ts',
    'src/adapter/aws-lambda/index.ts',
    'adapters/aws-lambda/src/index.ts',
    'src/other/index.ts',
  ];
  const sibs = findSiblingFiles('src/adapter/aws-lambda/handler.ts', all, new Set(['src/adapter/aws-lambda/handler.ts']));
  assert.equal(sibs[0], 'adapters/aws-lambda/src/handler.ts');
  assert.ok(sibs.includes('src/adapter/lambda-edge/handler.ts'));
  assert.ok(sibs.includes('adapters/lambda-edge/src/handler.ts'));
  assert.ok(!sibs.some(f => f.endsWith('.test.ts')));

  const generic = findSiblingFiles('src/adapter/aws-lambda/index.ts', all, new Set());
  assert.deepEqual(generic, ['adapters/aws-lambda/src/index.ts']);
  assert.deepEqual(findSiblingFiles('src/adapter/aws-lambda/handler.test.ts', all, new Set()), []);
});

test('before_agent_start は初回のみ目次を注入し、edit 時に類似未変更ファイルを 1 回通知する', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-sib-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'src/adapter/aws-lambda'), { recursive: true });
  mkdirSync(join(dir, 'adapters/aws-lambda/src'), { recursive: true });
  writeFileSync(join(dir, 'src/adapter/aws-lambda/handler.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'adapters/aws-lambda/src/handler.ts'), 'export const a = 1;\n');
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('add', '-A');
  git('commit', '-m', 'init');

  const handlers = new Map();
  harness({ on: (name, fn) => handlers.set(name, fn) });
  const ctx = { cwd: dir, ui: { confirm: async () => true } };

  const first = await handlers.get('before_agent_start')({ messageType: 'user', prompt: 'fix' }, ctx);
  assert.equal(first?.message?.customType, 'repo-overview');
  assert.equal(first?.message?.display, false);
  assert.match(first?.message?.content, /HARNESS REPO OVERVIEW/);

  const second = await handlers.get('before_agent_start')({ messageType: 'user', prompt: 'follow up' }, ctx);
  assert.equal(second, undefined);

  const edit1 = await handlers.get('tool_result')({
    toolName: 'edit',
    input: { path: 'src/adapter/aws-lambda/handler.ts' },
    isError: false,
    content: [{ type: 'text', text: 'Edited' }],
  }, ctx);
  assert.match(textOf(edit1), /adapters\/aws-lambda\/src\/handler\.ts/);

  // 同一タスク内の2回目の編集では同じ類似ファイルを重複通知しない
  const edit2 = await handlers.get('tool_result')({
    toolName: 'edit',
    input: { path: 'src/adapter/aws-lambda/handler.ts' },
    isError: false,
    content: [{ type: 'text', text: 'Edited again' }],
  }, ctx);
  assert.equal(edit2, undefined);
});
