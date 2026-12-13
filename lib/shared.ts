import { relative, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

export interface TextContentPart {
  type: string;
  text?: string;
}

export interface BeforeAgentStartEvent {
  messageType?: string;
  prompt?: string;
}

export interface ToolCallEvent {
  toolName?: string;
  toolCallId?: string;
  input?: Record<string, unknown>;
}

export interface ToolResultEvent {
  toolName?: string;
  toolCallId?: string;
  input?: Record<string, unknown>;
  isError?: boolean;
  durationMs?: number;
  content?: TextContentPart[];
}

export interface AgentBeforeSettleEvent {
  continue?: boolean;
  entries?: Array<Record<string, unknown>>;
}

export interface PiContext {
  cwd?: string;
  model?: {
    provider?: string;
    id?: string;
  };
  ui?: {
    confirm?: (title: string, message: string) => Promise<boolean>;
  };
}

export interface PiApi {
  on: (eventName: string, handler: (event: any, ctx?: PiContext) => any) => void;
}

const SIMPLE_VERIFY = new Set([
  'cargo',
  'rustc',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'pytest',
  'gradle',
  'gradlew',
  'mvn',
  'make',
  'cmake',
  'ctest',
  'dotnet',
  'adb',
  'tsc',
  'vitest',
  'jest',
]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/;
const WRAPPER_RE = /^(?:timeout(?:\s+-[a-zA-Z]\s+\S+|\s+--\S+)*\s+\d+\S*|time|env|sudo)\s+/;
const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|fixtures?)\/|(?:\.(?:test|spec)\.[^/]+)$/i;
const GENERIC_BASENAMES = new Set([
  'index.ts',
  'index.tsx',
  'index.js',
  'index.mjs',
  'index.cjs',
  'mod.rs',
  'lib.rs',
  'main.rs',
  'types.ts',
  'utils.ts',
  'constants.ts',
  'package.json',
  'cargo.toml',
  'readme.md',
  'tsconfig.json',
]);

export function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      current += ch;
      quote = ch;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      segments.push(current);
      current = '';
      continue;
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      segments.push(current);
      current = '';
      i++;
      continue;
    }
    if (ch === '|') {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

export function segmentIsVerify(segment: string): boolean {
  let rest = segment.trim().replace(/^\(+\s*/, '');
  for (let i = 0; i < 12; i++) {
    const before = rest;
    rest = rest.replace(ENV_ASSIGN_RE, '').replace(WRAPPER_RE, '');
    if (rest === before) break;
  }
  const m = rest.match(/^("[^"]*"|'[^']*'|\S+)\s*(.*)$/s);
  if (!m) return false;
  const first = m[1].replace(/^["']|["']$/g, '');
  const args = m[2] ?? '';
  const base = (first.split(/[\\/]/).pop() ?? '').replace(/\.exe$/i, '');
  if (SIMPLE_VERIFY.has(base)) return true;
  if (base === 'go') return /^(?:test|build|vet)\b/.test(args);
  if (base === 'node') return /(?:^|\s)--test\b/.test(args);
  if (/^python[23]?$/.test(base)) return /-m\s+(?:unittest|pytest)\b/.test(args);
  return false;
}

export function isVerifyCommand(command: string): boolean {
  return splitShellSegments(command).some(segmentIsVerify);
}

export function extractTimeoutSeconds(command: string): number | null {
  for (const segment of splitShellSegments(command)) {
    if (!segmentIsVerify(segment)) continue;
    let rest = segment.trim().replace(/^\(+\s*/, '');
    for (let i = 0; i < 12; i++) {
      const before = rest;
      rest = rest.replace(ENV_ASSIGN_RE, '');
      const m = rest.match(/^timeout(?:\s+-[a-zA-Z]\s+\S+|\s+--\S+)*\s+(\d+)([sm])?\b/);
      if (m) {
        const n = Number.parseInt(m[1], 10);
        if (!Number.isFinite(n) || n <= 0) return null;
        return m[2] === 'm' ? n * 60 : n;
      }
      rest = rest.replace(/^(?:time|env|sudo)\s+/, '');
      if (rest === before) break;
    }
  }
  return null;
}

export function extractText(content: TextContentPart[] | undefined): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text as string)
    .join('\n');
}

export function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

// Git ls-files returns paths relative to the invocation directory.
export function workspacePath(cwd: string, path: string): string {
  if (!path) return '';
  const rel = relative(cwd, resolve(cwd, path.replace(/\\/g, '/'))).replace(/\\/g, '/');
  return rel === '..' || rel.startsWith('../') || /^[A-Za-z]:/.test(rel) ? '' : rel;
}

export function listRepoFiles(cwd: string): string[] {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], {
      cwd,
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out.split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

export function findSiblingFiles(
  targetPath: string,
  allFiles: string[],
  alreadyTouched: Set<string>,
  limit = 8,
): string[] {
  const normTarget = normalizeRelPath(targetPath);
  if (!normTarget || TEST_FILE_RE.test(normTarget)) return [];

  const parts = normTarget.split('/');
  const base = parts[parts.length - 1] ?? '';
  if (!base) return [];
  const parent = parts.length >= 2 ? parts[parts.length - 2] : '';
  const grandParent = parts.length >= 3 ? parts[parts.length - 3] : '';
  const isGeneric = GENERIC_BASENAMES.has(base.toLowerCase());
  if (isGeneric && !parent) return [];

  const touchedNorm = new Set([...alreadyTouched].map(normalizeRelPath));
  const scored: Array<{ file: string; score: number }> = [];

  for (const raw of allFiles) {
    const f = normalizeRelPath(raw);
    if (!f || f === normTarget || touchedNorm.has(f) || TEST_FILE_RE.test(f)) continue;
    const fParts = f.split('/');
    const fBase = fParts[fParts.length - 1] ?? '';
    if (fBase !== base) continue;

    const fDirs = fParts.slice(0, -1);
    const matchesParent = Boolean(parent && fDirs.includes(parent));
    const matchesGrand = Boolean(grandParent && fDirs.includes(grandParent));
    if (isGeneric && !matchesParent) continue;

    const score = (matchesParent ? 2 : 0) + (matchesGrand ? 1 : 0);
    scored.push({ file: f, score });
  }

  scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  return scored.slice(0, limit).map(x => x.file);
}
