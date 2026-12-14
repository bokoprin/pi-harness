import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import lineNumbers, { numberLines, stripLineNumbers } from '../extensions/read-line-numbers.ts';

function fixture() {
  const handlers = new Map();
  lineNumbers({ on: (name, fn) => handlers.set(name, fn) });
  return handlers;
}

test('read の結果に offset から数えた行番号を付け、続きの案内は番号を付けずに残す', async () => {
  const h = fixture();
  const out = await h.get('tool_result')({
    toolName: 'read', input: { path: 'a.txt', offset: 10 }, isError: false,
    content: [{ type: 'text', text: 'foo\nbar\n\n[5 more lines in file. Use offset=12 to continue.]' }],
  });
  assert.equal(out.content[0].text, '10\tfoo\n11\tbar\n\n[5 more lines in file. Use offset=12 to continue.]');
  assert.equal(numberLines('a\nb\n', 1), '1\ta\n2\tb\n');
  assert.equal(numberLines('a\n\n[Showing lines 1-1 of 9. Use offset=2 to continue.]', 1), '1\ta\n\n[Showing lines 1-1 of 9. Use offset=2 to continue.]');
});

test('エラー・画像・read 以外の結果には触らない', async () => {
  const h = fixture();
  assert.equal(await h.get('tool_result')({ toolName: 'read', input: {}, isError: true, content: [{ type: 'text', text: 'ENOENT' }] }), undefined);
  assert.equal(await h.get('tool_result')({ toolName: 'bash', input: {}, isError: false, content: [{ type: 'text', text: 'x' }] }), undefined);
  assert.equal(await h.get('tool_result')({ toolName: 'read', input: {}, isError: false, content: [{ type: 'text', text: 'Read image file [image/png]' }] }), undefined);
  assert.equal(numberLines('[Line 3 is 80KB, exceeds 50KB limit. Use bash: sed]', 3), '[Line 3 is 80KB, exceeds 50KB limit. Use bash: sed]');
});

test('edit に写った行番号は、ファイルに一致する場合だけ取り除く', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-lines-'));
  try {
    writeFileSync(join(dir, 'a.txt'), 'alpha\r\nbeta\r\n');
    writeFileSync(join(dir, 'b.tsv'), '2\tbeta\n');
    const h = fixture();
    const ctx = { cwd: dir };
    const copied = { toolName: 'edit', input: { path: 'a.txt', edits: [{ oldText: '2\tbeta', newText: '2\tBETA' }] } };
    await h.get('tool_call')(copied, ctx);
    assert.deepEqual(copied.input.edits[0], { oldText: 'beta', newText: 'BETA' });
    // 行番号のような列がファイルに実在する場合はそのまま
    const real = { toolName: 'edit', input: { path: 'b.tsv', edits: [{ oldText: '2\tbeta', newText: '2\tgamma' }] } };
    await h.get('tool_call')(real, ctx);
    assert.deepEqual(real.input.edits[0], { oldText: '2\tbeta', newText: '2\tgamma' });
    assert.equal(stripLineNumbers('1\ta\nb'), '1\ta\nb');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
