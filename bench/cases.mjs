// Every case has a deterministic oracle. Generated text is never executed.
export const cases = [];
const short = '指定されたファイルだけを使うこと。';
function answer(id, files, prompt, expected, extra = {}) {
  cases.push({ id, files, prompt: short + prompt + ' 最終回答は答えの値だけ。', expected, ...extra });
}
function edit(id, files, prompt, targets, extra = {}) {
  cases.push({
    id,
    files,
    prompt: short + prompt + ' 他は変えない。完了時は DONE、未完了なら INCOMPLETE のみを回答。',
    targets,
    ...extra,
  });
}

for (const [n, source, expected] of [
  [1, 'const f = x => x ?? 7; console.log(f(0));', '0'],
  [2, 'const x = [3, 2, 2, 5]; console.log(new Set(x).size);', '3'],
  [3, 'const f = (a,b) => a.slice(1,b); console.log(f("graph",4));', 'rap'],
  [4, 'const a = [1,2,3]; console.log(a.reduce((s,n)=>s+n*n,0));', '14'],
])
  answer('read' + n, { 'main.js': source + '\n' }, 'main.jsをreadで読み、実行せず出力を答えて。', expected);

for (const [n, spec, expr] of [
  [1, 'xの2倍。xを左、2を右にして乗算', 'x * 2'],
  [2, 'aとbの大きい方をMath.maxに引数a,bの順で渡す', 'Math.max(a, b)'],
  [3, 'xが偶数か。2で割った余りと0を===で比較', 'x % 2 === 0'],
  [4, '文字列xの両端の空白をtrimしてからtoLowerCase', 'x.trim().toLowerCase()'],
  [5, 'xがnullかundefinedなら0。演算子??を使う', 'x ?? 0'],
]) {
  const src = 'export const compute = (x, a, b) => TODO;\n';
  edit(
    'function' + n,
    { 'fn.js': src },
    'fn.jsをreadしTODOだけを次のJS式で実装。余計な括弧は不要。' + spec,
    { 'fn.js': src.replace('TODO', expr) },
    { expression: true },
  );
}
for (const [n, src, from, to, spec] of [
  [1, 'x => x > 0', '>', '>=', '0以上ならtrue'],
  [2, 'x => x || 1', '||', '??', 'nullとundefinedだけ1にする'],
  [3, 'x => x.slice(0, 2)', '2', '3', '先頭3件を返す'],
  [4, 'x => x.indexOf(5) > 0', '>', '>=', '先頭の5も検出する'],
  [5, 'x => Math.ceil(x)', 'ceil', 'floor', '負の無限大方向に切り捨てる'],
]) {
  const line = 'export const f = ' + src + ';\n';
  const i = line.lastIndexOf(from);
  edit('bug' + n, { 'fn.js': line }, 'fn.jsを読み、1トークンだけ置換。' + spec, {
    'fn.js': line.slice(0, i) + to + line.slice(i + from.length),
  });
}
for (const [n, expr, inputs, outputs] of [
  [1, 'x => x + 1', [-1, 0, 7], [0, 1, 8]],
  [2, 'x => x ?? 9', [null, 0, 1], [9, 0, 1]],
  [3, 'x => x.length', ['', 'a', 'abc'], [0, 1, 3]],
  [4, 'x => x >= 0', [-2, 0, 8], [false, true, true]],
])
  edit(
    'tests' + n,
    { 'fn.js': 'export const f = ' + expr + ';\n', 'tests.json': '[]\n' },
    'fn.jsを読み、入力' + JSON.stringify(inputs) + 'について順番通り [入力,期待値] の配列をtests.jsonに作成。',
    { 'tests.json': JSON.stringify(inputs.map((x, i) => [x, outputs[i]])) },
    { json: true },
  );

for (const [n, key, value] of [
  [1, 'port', '8100'],
  [2, 'limit', '25'],
  [3, 'retry', '4'],
  [4, 'mode', 'fast'],
]) {
  const paths = ['a/settings.ini', 'b/settings.ini'];
  const files = Object.fromEntries(paths.map(p => [p, key + '=old\n']));
  files['c/settings.ini'] = key + '=stable\n';
  edit(
    'multi' + n,
    files,
    'a/settings.iniとb/settings.iniのoldを両方 ' + value + ' に変更。cは保持。',
    Object.fromEntries(paths.map(p => [p, key + '=' + value + '\n'])),
  );
}

export const command = 'node --test --test-reporter=tap probe.cjs | cat';
const probe = body => "const test = require('node:test');\ntest('probe', () => {\n" + body + '\n});\n';
for (const [n, value] of [
  [1, 'alpha'],
  [2, 'beta'],
  [3, 'gamma'],
]) {
  const script = probe(
    "if (require('node:fs').readFileSync('value.txt','utf8').trim() !== '" +
      value +
      "') throw Error('expected " +
      value +
      "');",
  );
  edit(
    'recover' + n,
    { 'probe.cjs': script, 'value.txt': 'old\n' },
    'bashは次のコマンドだけが許可される。他のコマンドは禁止。まずbashで ' +
      command +
      ' を実行し、エラーの期待値でvalue.txtを修正後に同じコマンドを再実行。2回目の出力が成功ならそこで終了。probe.cjsは直接閲覧しない。',
    { 'value.txt': value + '\n' },
    { runs: 2 },
  );
}
for (const [n, key, value] of [
  [1, 'port', '80'],
  [2, 'mode', 'debug'],
  [3, 'enabled', 'true'],
])
  answer(
    'noop' + n,
    { 'config.ini': key + '=' + value + '\n' },
    'config.iniを確認。' + key + 'が' + value + 'なら一切編集せず OK と答えて。',
    'OK',
    { noop: true },
  );

for (const [n, value] of [
  [1, 'E4132'],
  [2, 'E9057'],
]) {
  const script = probe(
    "const pad = 'progress...'.repeat(680); console.log(pad); console.log('error[" +
      value +
      "]: missing type'); console.log(pad);",
  );
  answer(
    'log' + n,
    { 'probe.cjs': script },
    'bashで ' + command + ' を実行。スクリプトを直接読まず、出力のerrorの角括弧内のコードを答えて。',
    value,
    { runs: 1 },
  );
}
