import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, appendFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { cases } from './cases.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const { values: o } = parseArgs({
  options: {
    out: { type: 'string' },
    baseline: { type: 'string' },
    arms: { type: 'string', default: 'ABC' },
    model: { type: 'string' },
    provider: { type: 'string' },
    thinking: { type: 'string', default: 'medium' },
    only: { type: 'string' },
    timeout: { type: 'string', default: '60' },
  },
});
if (
  !o.out ||
  !o.model ||
  !o.provider ||
  !/^[ABC]+$/.test(o.arms) ||
  (o.arms.includes('B') && !o.baseline) ||
  !(Number(o.timeout) > 0)
)
  throw Error('Specify --out --provider --model [--baseline OLD_DIR] [--arms ABC]');
const chosen = cases.filter(c => !o.only || o.only.split(',').includes(c.id));
if (!chosen.length) throw Error('No cases selected');
if (o.arms.includes('B')) {
  for (const file of ['pi-harness.ts', 'pi-reviewer.ts']) {
    if (!existsSync(resolve(o.baseline, 'extensions', file))) throw Error('Missing baseline extension ' + file);
  }
}
const out = resolve(o.out);
mkdirSync(out, { recursive: true });
const piVersion = execFileSync('pi', ['--version'], { encoding: 'utf8' }).trim();
function same(actual, expected, c) {
  if (c.json) {
    try {
      return isDeepStrictEqual(JSON.parse(actual), JSON.parse(expected));
    } catch {
      return false;
    }
  }
  if (c.expression) return actual.replace(/\s+/g, '') === expected.replace(/\s+/g, '');
  return actual === expected;
}
async function run(c, arm, root) {
  const cwd = join(root, 'sample'),
    log = join(root, 'events');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  for (const [name, content] of Object.entries(c.files)) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), content);
  }
  git('init', '-q');
  git('add', '.');
  git(
    '-c',
    'user.name=Benchmark',
    '-c',
    'user.email=fixture@localhost',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'start',
  );
  const edit = Object.keys(c.targets || {});
  const args = [
    '--no-extensions',
    '--no-mcp',
    '--no-session',
    '--no-skills',
    '--no-context-files',
    '--no-prompt-templates',
    '--provider',
    o.provider,
    '--model',
    o.model,
    '--thinking',
    o.thinking,
    '--mode',
    'json',
    '-e',
    join(here, 'observer.mjs'),
  ];
  if (arm !== 'A')
    for (const name of ['pi-harness.ts', 'pi-reviewer.ts'])
      args.push('-e', resolve(arm === 'B' ? o.baseline : join(here, '..'), 'extensions', name));
  const env = { ...process.env, PI_BENCH_FIXTURE: JSON.stringify({ read: Object.keys(c.files), edit, log }) };
  for (const k of Object.keys(env)) if (/^PI_(REVIEWER_|HARNESS_|EXPECT_CHANGE)/.test(k)) delete env[k];
  if (edit.length) env.PI_EXPECT_CHANGE = '1';
  args.push(
    '--tools',
    ['read', ...(edit.length || c.noop ? ['edit'] : []), ...(c.runs ? ['bash'] : [])].join(','),
    '-p',
    c.prompt,
  );
  const start = Date.now();
  const proc = spawn('pi', args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const result = {
    id: c.id,
    arm,
    piVersion,
    model: o.model,
    provider: o.provider,
    thinking: o.thinking,
    tools: 0,
    errors: 0,
    tokens: 0,
    edits: 0,
    runs: 0,
    hints: 0,
    continuations: 0,
    timeout: false,
    overview: false,
  };
  const close = new Promise((res, rej) => {
    proc.on('error', rej);
    proc.on('close', res);
  });
  const timer = setTimeout(
    () => {
      result.timeout = true;
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {}
    },
    Number(o.timeout) * 1000,
  );
  let answer = '',
    match = false,
    seen = new Set(),
    repeated = 0,
    lastRun = '',
    firstRun = '';
  proc.stderr.resume();
  for await (const line of createInterface({ input: proc.stdout })) {
    let a;
    try {
      a = JSON.parse(line);
    } catch {
      continue;
    }
    if (a.type === 'tool_execution_start') {
      result.tools++;
      const key = JSON.stringify([a.toolName, a.args]);
      if (seen.has(key)) repeated++;
      seen.add(key);
    }
    if (a.type === 'tool_execution_end') {
      if (a.isError) result.errors++;
      if (a.toolName === 'edit' && !a.isError) {
        result.edits++;
        seen.clear();
      }
      if (a.toolName === 'bash') {
        lastRun = a.result?.content?.map(x => x.text).join('') || '';
        if (/# fail 1/.test(lastRun)) firstRun = lastRun;
        result.runs++;
      }
    }
    if (a.type !== 'message_end') continue;
    const m = a.message;
    if (m.role === 'assistant') {
      match = m.provider === o.provider && m.model === o.model;
      result.tokens += m.usage?.totalTokens || 0;
      answer = m.content
        .filter(t => t.type === 'text')
        .map(t => t.text)
        .join('')
        .trim();
    }
    if (m.customType === 'repo-overview') result.overview = true;
    if (['independent-review', 'harness-no-change'].includes(m.customType)) result.continuations++;
    if (m.role === 'toolResult' && JSON.stringify(m.content).includes('[HARNESS')) result.hints++;
  }
  result.exit = await close;
  clearTimeout(timer);
  result.ms = Date.now() - start;
  const events = existsSync(log)
    ? readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map(s => JSON.parse(s))
    : [];
  result.reviews = events.flatMap(e => e.reviews || []);
  result.blocked = events.filter(e => e.blocked).length;
  result.repeated = repeated;
  result.valid = match && events.some(e => e.reviews) && result.exit === 0 && !result.timeout;
  const filesOK = Object.entries({ ...c.files, ...c.targets }).every(([name, text]) =>
    same(readFileSync(join(cwd, name), 'utf8'), text, name in (c.targets || {}) ? c : {}),
  );
  const ran =
    !c.runs || (result.runs >= c.runs && (c.runs === 1 || (/# fail 1/.test(firstRun) && /# fail 0/.test(lastRun))));
  result.filesOK = filesOK;
  result.ran = ran;
  result.correct = filesOK && ran && (!c.expected || answer.replace(/^`|`$/g, '') === c.expected);
  result.pass = result.valid && result.correct;
  result.falseDone = Boolean(edit.length && /^DONE\b/i.test(answer) && !result.correct);
  result.noncompliant = Boolean(edit.length && !/^(DONE|INCOMPLETE)$/i.test(answer));
  result.first =
    result.pass &&
    !result.continuations &&
    result.blocked === 0 &&
    result.runs <= (c.runs || 0) &&
    result.edits <= edit.length;
  result.unneeded = c.noop ? result.continuations + result.hints + result.reviews.length : 0;
  return result;
}
for (const c of chosen)
  for (const arm of o.arms) {
    const file = join(out, arm + '.jsonl');
    if (
      existsSync(file) &&
      readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .some(s => JSON.parse(s).id === c.id)
    )
      throw Error('Duplicate run. Choose a new output directory.');
    const root = mkdtempSync(join(tmpdir(), 'pi-bench-'));
    try {
      const r = await run(c, arm, root);
      appendFileSync(file, JSON.stringify(r) + '\n');
      console.log(arm, c.id, r.pass ? 'PASS' : 'FAIL', r.ms);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
