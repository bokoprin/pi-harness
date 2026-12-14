import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import citationCheck, { checkAnswer } from '../extensions/citation-check.ts';

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'pi-cite-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'shape.h'), 'class Shape {\npublic:\n  virtual double area() const;\n};\n');
  writeFileSync(join(dir, 'src', 'circle.cpp'), [
    '#include "shape.h"', ...Array(20).fill('// ...'), 'class Circle : public Shape {};', '',
    'double Circle::area() const {', '  double r = radius();', '  return 3.14 * r * r;', '}', '',
    'void Circle::draw() {', '  paint();', '}',
  ].join('\n'));
  return dir;
}

test('正しい根拠には何も言わず、関数の本体の行や数行のずれも許す', () => {
  const dir = repo();
  try {
    const seen = 'Circle::area Circle::draw';
    assert.deepEqual(checkAnswer('`Circle::area` は `src/circle.cpp:24` で定義されています。', dir, seen), []);
    assert.deepEqual(checkAnswer('`Circle::area` の計算は `src/circle.cpp:26` で行います。', dir, seen), []);
    assert.deepEqual(checkAnswer('`area` は `src/shape.h:3` です。', dir, seen), []);
    // 何の根拠か書かれていない引用は判定しない
    assert.deepEqual(checkAnswer('根拠: src/circle.cpp:30', dir, seen), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('行番号のずれ・存在しないファイル・存在しないメンバー・読んでいない名前を具体的に指摘する', () => {
  const dir = repo();
  try {
    const [wrongLine] = checkAnswer('`Circle::draw` は `src/circle.cpp:1` で定義されています。', dir, 'Circle::draw');
    assert.match(wrongLine, /src\/circle\.cpp:1：この行には `Circle`・`draw` がありません。`draw` は src\/circle\.cpp の 29 行目にあります/);
    assert.match(checkAnswer('`Circle::area` は `src/circle.cpp:500` です。', dir, 'Circle::area')[0], /31 行しかありません/);
    assert.match(checkAnswer('`Circle::area` は `src/main.cpp:3` です。', dir, 'Circle::area')[0], /見つかりません/);
    assert.match(checkAnswer('`Circle::area` は `lib/circle.cpp:24` です。', dir, 'Circle::area')[0], /正しいパスは src\/circle\.cpp です/);
    assert.match(checkAnswer('`Circle::resize` を呼びます。', dir, 'Circle::resize')[0], /`resize` という名前はこのコードに見つかりません/);
    assert.match(checkAnswer('`Circle::draw` を呼びます。', dir, '')[0], /ツール結果に一度も出ていません.*Circle::draw/);
    // このコードに無いクラス（外部ライブラリ）は判定しない
    assert.deepEqual(checkAnswer('`QWidget::show` と `std::vector::push_back` を使います。', dir, ''), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('食い違いがあれば1回だけ差し戻し、依頼が変わるまで繰り返さない', async () => {
  const dir = repo();
  try {
    const handlers = new Map();
    citationCheck({ on: (name, fn) => handlers.set(name, fn) });
    const ctx = { cwd: dir };
    const event = text => ({
      entries: [], outcome: 'completed',
      context: { contextMessages: [
        { role: 'user', content: '質問' },
        { role: 'toolResult', content: [{ type: 'text', text: 'Circle::draw' }] },
        { role: 'assistant', content: [{ type: 'text', text }] },
      ] },
    });
    const bad = '`Circle::draw` は `src/circle.cpp:1` です。';
    await handlers.get('before_agent_start')({ messageType: 'user' });
    const first = await handlers.get('agent_before_settle')(event(bad), ctx);
    assert.equal(first.continue, true);
    assert.equal(first.entries[0].customType, 'citation-check');
    assert.match(first.entries[0].content, /CITATION CHECK/);
    assert.equal(await handlers.get('agent_before_settle')(event(bad), ctx), undefined);
    await handlers.get('before_agent_start')({ messageType: 'user' });
    assert.equal(await handlers.get('agent_before_settle')(event('`Circle::draw` は `src/circle.cpp:29` です。'), ctx), undefined);
    assert.equal(await handlers.get('agent_before_settle')({ ...event(bad), outcome: 'aborted' }, ctx), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
