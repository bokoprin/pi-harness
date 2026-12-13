// Compare the visible worktree with the beginning of this request. Never stage
// files or put snapshots of the user's uncommitted work into Git's object DB.
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';

const LOCKS = new Set([
  'Cargo.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'poetry.lock',
  'uv.lock',
]);
const LIMIT = 16_000;
const MAX_FILE = 256 * 1024;
const MAX_SNAPSHOT = 4 * 1024 * 1024;
const MAX_DIRTY_FILES = 2000;
const DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--relative', '--no-color'];
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

export function getHeadCommit(cwd: string): string {
  try {
    return git(cwd, 'rev-parse', '--verify', 'HEAD').trim();
  } catch {
    return '';
  }
}

interface State {
  key: string;
  text?: string;
  metadataOnly?: boolean;
  bytes?: number;
}
export interface Baseline {
  cwd: string;
  head: string;
  dirty: Map<string, State>;
}
type Stats = Map<string, number>;

// Use NUL delimiters so spaces, quotes and non-ASCII filenames survive.
function paths(cwd: string, head: string, namesOnly = false): Stats {
  const stats: Stats = new Map();
  if (head) {
    for (const row of git(cwd, ...DIFF, namesOnly ? '--name-only' : '--numstat', '-z', head, '--', '.').split('\0')) {
      if (!row) continue;
      if (namesOnly) {
        stats.set(row, 0);
        continue;
      }
      const [a, d, ...rest] = row.split('\t');
      stats.set(rest.join('\t'), (Number(a) || 0) + (Number(d) || 0));
    }
  }
  const others = git(cwd, 'ls-files', '--others', ...(head ? [] : ['--cached']), '--exclude-standard', '-z', '--', '.');
  for (const f of others.split('\0')) if (f && !stats.has(f)) stats.set(f, -1);
  return stats;
}

function state(cwd: string, name: string, budget: number): State {
  const path = join(cwd, name);
  try {
    const st = lstatSync(path);
    const meta = [st.mode, st.size, st.mtimeMs, st.ctimeMs].join('/');
    if (budget <= 0 || !st.isFile() || st.size > Math.min(MAX_FILE, budget) || LOCKS.has(basename(name)))
      return { key: meta, metadataOnly: true };
    // A previously dirty subdirectory may now be a link. Never follow it
    // when reconstructing a path that is absent from the current Git list.
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (lstatSync(join(cwd, ...parts.slice(0, i))).isSymbolicLink()) return { key: 'absent' };
    }
    const buf = readFileSync(path);
    return {
      bytes: buf.length,
      key: st.mode + ':' + createHash('sha256').update(buf).digest('hex'),
      text: buf.includes(0) ? undefined : buf.toString('utf8'),
    };
  } catch {
    return { key: 'absent' };
  }
}

export function captureBaseline(cwd: string): Baseline | undefined {
  try {
    const head = getHeadCommit(cwd);
    const dirty = new Map<string, State>();
    const names = paths(cwd, head, true);
    if (names.size > MAX_DIRTY_FILES) return undefined;
    let budget = MAX_SNAPSHOT;
    for (const name of names.keys()) {
      const item = state(cwd, name, budget);
      dirty.set(name, item);
      budget -= item.bytes ?? 0;
    }
    return { cwd, head, dirty };
  } catch {
    return undefined;
  }
}

function delta(old: string, current: string): string {
  if (old === current) return '';
  const dir = mkdtempSync(join(tmpdir(), 'pi-diff-'));
  try {
    writeFileSync(join(dir, 'before'), old, { mode: 0o600 });
    writeFileSync(join(dir, 'after'), current, { mode: 0o600 });
    const r = spawnSync(
      'git',
      ['diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', '--', 'before', 'after'],
      { cwd: dir, encoding: 'utf8', timeout: 2000 },
    );
    if (r.status !== 1) return '';
    // Git can append a previous source line to the hunk header even at -U0.
    return r.stdout.slice(r.stdout.indexOf('@@')).replace(/^(@@ -[0-9,]+ .*? @@).*$/gm, '$1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function collectGitContext(cwd: string, startCommit = '', base?: Baseline) {
  const empty = { status: '', diff: '', changedFiles: 0, changedLines: 0, available: false };
  try {
    if (base && base.cwd !== cwd) return empty;
    const head = base?.head ?? (startCommit || getHeadCommit(cwd));
    const current = paths(cwd, head);
    if (current.size > MAX_DIRTY_FILES) return empty;
    const names = new Set([...current.keys(), ...(base?.dirty.keys() ?? [])]);
    const status: string[] = [];
    const tracked: string[] = [];
    let changedLines = 0;
    let diff = '';
    let previews = 0;
    for (const name of names) {
      const old = base?.dirty.get(name);
      const count = current.get(name) ?? -1;
      const locked = LOCKS.has(basename(name));
      if (!old && count >= 0) {
        status.push('M ' + name);
        if (!locked) {
          changedLines += count;
          if (tracked.length < 100) tracked.push(name);
        }
        continue;
      }
      const now = state(cwd, name, old?.metadataOnly || (!old && previews >= 20) ? 0 : MAX_FILE);
      if (old?.key === now.key || (!old && now.key === 'absent')) continue;
      status.push((now.key === 'absent' ? 'D ' : old ? 'M ' : '?? ') + name);
      if (locked || diff.length >= LIMIT || previews++ >= 20) continue;
      // Omit content if the previous state could not be safely compared.
      if ((old && old.key !== 'absent' && old.text === undefined) || (now.key !== 'absent' && now.text === undefined))
        continue;
      const before = old?.text ?? '';
      const after = now.text ?? '';
      if (!old && Buffer.byteLength(after) > 32768) continue;
      const body = before ? delta(before, after) : after.replace(/^(?!$)|^(?=\n)/gm, '+');
      changedLines += (body.match(/^[+-]/gm) || []).length;
      diff += ('\n--- a/' + name + '\n+++ b/' + name + '\n' + body + '\n').slice(0, old ? LIMIT : 4000);
    }
    if (tracked.length) {
      try {
        diff = git(cwd, '--literal-pathspecs', ...DIFF, head, '--', ...tracked) + diff;
      } catch {
        diff += '\n[tracked diff unavailable]';
      }
    }
    return {
      status: status.join('\n'),
      diff: diff.slice(0, LIMIT),
      changedFiles: status.length,
      changedLines,
      available: true,
    };
  } catch {
    return empty;
  }
}
