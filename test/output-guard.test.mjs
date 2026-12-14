import assert from 'node:assert/strict';
import { test } from 'node:test';
import guard, { answerFromThinking, detect, findRepetition } from '../extensions/output-guard.ts';

function fixture() {
  const handlers = new Map();
  const sent = [];
  let aborted = 0;
  guard({ on: (name, fn) => handlers.set(name, fn), sendMessage: (m, o) => sent.push([m, o]) });
  const ctx = { abort: () => { aborted++; } };
  return { h: handlers, ctx, sent, aborted: () => aborted };
}
const msg = (text, extra = []) => ({ role: 'assistant', content: [...extra, { type: 'text', text }] });

test('本文に書かれたツール呼び出しの書式を検知し、通常の回答やコードブロックは検知しない', () => {
  assert.equal(detect('調べます。\n\n<tool_code>\n<bash>grep x .</bash>').kind, 'fake_tool');
  assert.equal(detect('探します。\n\n<tools>\n<bash>\nls\n</bash>').index, 7);
  assert.equal(detect('call:edit{edits:[{newText:<|"|>x<|"|>}]}').kind, 'fake_tool');
  assert.equal(detect('## 結論\n' + Array.from({ length: 200 }, (_, i) => `- 項目${i}: f${i}() を呼ぶ`).join('\n')), null);
  assert.equal(detect('```xml\n<config>\n  <bash>no</bash>\n</config>\n```'), null);
});

test('同じ語句の繰り返しは、繰り返しが始まった位置を返す', () => {
  const text = '確認します。\n\n' + '同じ語句を繰り返す。'.repeat(200);
  assert.equal(findRepetition(text), '確認します。\n\n'.length);
  assert.equal(findRepetition('短い'.repeat(10)), -1);
});

test('生成中に検知したら打ち切り、異常部分を除いて、実行が止まったあとに1回だけ続きを促す', async () => {
  const { h, ctx, sent, aborted } = fixture();
  await h.get('before_agent_start')({ messageType: 'user' });
  await h.get('message_start')({ message: { role: 'assistant' } });
  const bad = '調べます。\n\n<tool_code>\n<bash>grep -r x .</bash>\n</tool_code>' + 'x'.repeat(200);
  await h.get('message_update')({ message: msg(bad) }, ctx);
  assert.equal(aborted(), 1);
  const end = await h.get('message_end')({ message: { ...msg(bad), stopReason: 'aborted' } });
  assert.deepEqual(end.message.content, [{ type: 'text', text: '調べます。' }]);
  await h.get('agent_settled')({ aborted: true });
  assert.equal(sent.length, 1);
  assert.match(sent[0][0].content, /OUTPUT GUARD/);
  assert.deepEqual(sent[0][1], { triggerTurn: true });
});

test('生成の終わりに検知した場合は agent_before_settle で続きを促し、上限回数で止める', async () => {
  const { h } = fixture();
  await h.get('before_agent_start')({ messageType: 'user' });
  const rep = '結論です。\n' + '同じ語句を繰り返す。'.repeat(200);
  for (let i = 0; i < 3; i++) {
    await h.get('message_start')({ message: { role: 'assistant' } });
    const end = await h.get('message_end')({ message: { ...msg(rep), stopReason: 'length' } });
    const settle = await h.get('agent_before_settle')({ entries: [], outcome: 'completed' });
    if (i < 2) {
      assert.equal(end.message.content[0].text, '結論です。');
      assert.equal(settle.continue, true);
      assert.equal(settle.entries[0].customType, 'output-guard');
    } else {
      assert.equal(end, undefined);
      assert.equal(settle, undefined);
    }
  }
});

test('本文が空で答えが思考欄にある場合は本文に移し、ツール呼び出しや短い思考には触らない', async () => {
  const { h } = fixture();
  const answer = '## 結論\n' + '- 処理はクラスAの関数Bで行われ、結果は呼び出し元に返されます。\n'.repeat(15);
  const end = await h.get('message_end')({ message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'thought\n' + answer }, { type: 'text', text: '' }] } });
  assert.equal(end.message.content.at(-1).text, answer.trim());
  assert.equal(answerFromThinking('少し考える'), null);
  assert.equal(await h.get('message_end')({ message: { role: 'assistant', content: [{ type: 'thinking', thinking: answer }, { type: 'toolCall', name: 'read' }] } }), undefined);
});
