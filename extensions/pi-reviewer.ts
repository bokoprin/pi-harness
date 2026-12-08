// Independent pre-completion reviewer extension for Pi:
// Runs a fresh-context review before settling when substantial changes were made,
// and requests continuation with blocking issues if requirements or tests are incomplete.

import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  extractText,
  findSiblingFiles,
  isVerifyCommand,
  listRepoFiles,
  type AgentBeforeSettleEvent,
  type BeforeAgentStartEvent,
  type PiApi,
  type PiContext,
  type ToolResultEvent,
} from '../lib/shared.ts';

const MAX_REVIEWS = 2;
const MAX_DIFF_CHARS = 16_000;
const MAX_UNTRACKED_FILES = 20;
const MAX_UNTRACKED_TOTAL_CHARS = 4_000;
const MAX_UNTRACKED_FILE_BYTES = 32 * 1024;
const REVIEW_TIMEOUT_MS = 75_000;
const LOCKFILE_NAMES = new Set([
  'Cargo.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'poetry.lock',
  'uv.lock',
]);
const LOCKFILE_EXCLUDES = [...LOCKFILE_NAMES].map(name => `:!${name}`);

const REVIEW_SYSTEM_PROMPT = `You are an independent code reviewer inspecting changes in a fresh context.
Evaluate the implementation against the original user request, the git diff, and the verification output.
Only report real blocking defects (missing requirements, unimplemented behavior, missing parallel updates in related modules/packages, failing or missing tests, broken builds, unintended destructive edits). Do NOT fail for minor style preferences.
Respond with JSON only (no markdown prose outside JSON):
{"verdict":"pass"|"fail","blocking_issues":["..."],"non_blocking_issues":["..."]}`;

export interface ReviewVerdict {
  verdict: 'pass' | 'fail';
  blocking_issues: string[];
  non_blocking_issues: string[];
}

function validateVerdictObject(obj: unknown): ReviewVerdict | null {
  if (!obj || typeof obj !== 'object') return null;
  const rec = obj as Record<string, unknown>;
  if (rec.verdict !== 'pass' && rec.verdict !== 'fail') return null;
  const toList = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 8) : [];
  return {
    verdict: rec.verdict,
    blocking_issues: toList(rec.blocking_issues),
    non_blocking_issues: toList(rec.non_blocking_issues),
  };
}

function extractBalancedJsonObjects(text: string): string[] {
  const results: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          results.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return results;
}

export function parseReviewVerdict(raw: string): ReviewVerdict | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    const direct = validateVerdictObject(JSON.parse(trimmed));
    if (direct) return direct;
  } catch {}

  const fenced = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenced.length - 1; i >= 0; i--) {
    try {
      const parsed = validateVerdictObject(JSON.parse(fenced[i][1].trim()));
      if (parsed) return parsed;
    } catch {}
  }

  const candidates = extractBalancedJsonObjects(trimmed);
  for (let i = candidates.length - 1; i >= 0; i--) {
    try {
      const parsed = validateVerdictObject(JSON.parse(candidates[i]));
      if (parsed) return parsed;
    } catch {}
  }
  return null;
}

export function shouldTriggerReview(stats: {
  changedFiles: number;
  changedLines: number;
  touchedCount: number;
  reviewCount: number;
  maxReviews?: number;
}): boolean {
  const max = stats.maxReviews ?? MAX_REVIEWS;
  if (stats.reviewCount >= max) return false;
  return stats.changedFiles >= 2 || stats.changedLines >= 30 || stats.touchedCount >= 2;
}

function sumNumstat(numstat: string): number {
  let total = 0;
  for (const line of numstat.split(/\r?\n/)) {
    const [a, d] = line.split('\t');
    const add = Number.parseInt(a, 10);
    const del = Number.parseInt(d, 10);
    if (Number.isFinite(add)) total += add;
    if (Number.isFinite(del)) total += del;
  }
  return total;
}

export function getHeadCommit(cwd: string): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', timeout: 3000 }).trim();
  } catch {
    return '';
  }
}

function collectUntrackedPreview(cwd: string, untrackedPaths: string[]): { diff: string; lines: number } {
  if (untrackedPaths.length === 0) return { diff: '', lines: 0 };

  const chunks: string[] = [];
  let usedChars = 0;
  let totalLines = 0;
  let scanned = 0;

  for (const rel of untrackedPaths) {
    if (scanned >= MAX_UNTRACKED_FILES || usedChars >= MAX_UNTRACKED_TOTAL_CHARS) break;
    const base = rel.split(/[\\/]/).pop() ?? '';
    if (LOCKFILE_NAMES.has(base)) continue;
    const abs = join(cwd, rel);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > MAX_UNTRACKED_FILE_BYTES) continue;
    scanned++;
    let buf: Buffer;
    try {
      buf = readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    const text = buf.toString('utf8');
    const fileLines = text ? text.split(/\r?\n/) : [];
    totalLines += fileLines.length;

    const header = `diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}\n`;
    const body = fileLines.map(l => `+${l}`).join('\n');
    const remaining = MAX_UNTRACKED_TOTAL_CHARS - usedChars;
    const section = `${header}${body}`.slice(0, remaining);
    chunks.push(section);
    usedChars += section.length;
  }

  return { diff: chunks.join('\n\n'), lines: totalLines };
}

export function collectGitContext(cwd: string, startCommit = '') {
  try {
    let status = execFileSync('git', ['status', '--porcelain', '-u'], {
      cwd,
      encoding: 'utf8',
      timeout: 4000,
    }).trim();

    const statusLines = status ? status.split(/\r?\n/).filter(Boolean) : [];
    const untrackedPaths: string[] = [];
    let hasTrackedChanges = false;
    for (const line of statusLines) {
      if (line.startsWith('?? ')) {
        const rawPath = line.slice(3).trim().replace(/^"|"$/g, '');
        if (rawPath) untrackedPaths.push(rawPath);
      } else {
        hasTrackedChanges = true;
      }
    }

    // Fast path: clean working tree with no new commits
    if (statusLines.length === 0) {
      if (!startCommit) {
        return { status: '', diff: '', changedFiles: 0, changedLines: 0 };
      }
      const head = getHeadCommit(cwd);
      if (!head || head === startCommit) {
        return { status: '', diff: '', changedFiles: 0, changedLines: 0 };
      }
      const pathArgs = ['--', '.', ...LOCKFILE_EXCLUDES];
      const range = `${startCommit}..HEAD`;
      const cStatus = execFileSync('git', ['diff', '--name-status', range, ...pathArgs], {
        cwd,
        encoding: 'utf8',
        timeout: 4000,
      }).trim();
      if (!cStatus) {
        return { status: '', diff: '', changedFiles: 0, changedLines: 0 };
      }
      const cStat = execFileSync('git', ['diff', '--stat', range, ...pathArgs], {
        cwd,
        encoding: 'utf8',
        timeout: 4000,
      }).trim();
      const cNumstat = execFileSync('git', ['diff', '--numstat', range, ...pathArgs], {
        cwd,
        encoding: 'utf8',
        timeout: 4000,
      }).trim();
      const cDiff = execFileSync('git', ['diff', range, ...pathArgs], {
        cwd,
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      });
      const formatted = cStat && cDiff.trim() ? `${cStat}\n\n${cDiff}` : cDiff;
      return {
        status: cStatus,
        diff: formatted.slice(0, MAX_DIFF_CHARS),
        changedFiles: cStatus.split(/\r?\n/).filter(Boolean).length,
        changedLines: sumNumstat(cNumstat),
      };
    }

    const pathArgs = ['--', '.', ...LOCKFILE_EXCLUDES];
    let diff = '';
    let changedLines = 0;

    if (hasTrackedChanges) {
      const head = getHeadCommit(cwd);
      const diffTarget = head ? ['HEAD'] : [];
      const stat = execFileSync('git', ['diff', ...diffTarget, '--stat', ...pathArgs], {
        cwd,
        encoding: 'utf8',
        timeout: 4000,
      }).trim();
      const numstat = execFileSync('git', ['diff', ...diffTarget, '--numstat', ...pathArgs], {
        cwd,
        encoding: 'utf8',
        timeout: 4000,
      }).trim();
      const trackedDiff = execFileSync('git', ['diff', ...diffTarget, ...pathArgs], {
        cwd,
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      });
      changedLines += sumNumstat(numstat);
      diff = stat && trackedDiff.trim() ? `${stat}\n\n${trackedDiff}` : trackedDiff;
    }

    if (untrackedPaths.length > 0) {
      const untracked = collectUntrackedPreview(cwd, untrackedPaths);
      changedLines += untracked.lines;
      if (untracked.diff) {
        diff = diff.trim() ? `${diff}\n\n${untracked.diff}` : untracked.diff;
      }
    }

    let changedFiles = statusLines.length;

    if (!diff.trim() && startCommit) {
      const head = getHeadCommit(cwd);
      if (head && head !== startCommit) {
        const range = `${startCommit}..HEAD`;
        const cStatus = execFileSync('git', ['diff', '--name-status', range, ...pathArgs], {
          cwd,
          encoding: 'utf8',
          timeout: 4000,
        }).trim();
        if (cStatus) {
          const cStat = execFileSync('git', ['diff', '--stat', range, ...pathArgs], {
            cwd,
            encoding: 'utf8',
            timeout: 4000,
          }).trim();
          const cNumstat = execFileSync('git', ['diff', '--numstat', range, ...pathArgs], {
            cwd,
            encoding: 'utf8',
            timeout: 4000,
          }).trim();
          const cDiff = execFileSync('git', ['diff', range, ...pathArgs], {
            cwd,
            encoding: 'utf8',
            timeout: 5000,
            maxBuffer: 1024 * 1024,
          });
          status = status ? `${status}\n${cStatus}` : cStatus;
          changedFiles = Math.max(changedFiles, cStatus.split(/\r?\n/).filter(Boolean).length);
          changedLines = Math.max(changedLines, sumNumstat(cNumstat));
          diff = cStat && cDiff.trim() ? `${cStat}\n\n${cDiff}` : cDiff;
        }
      }
    }

    return { status, diff: diff.slice(0, MAX_DIFF_CHARS), changedFiles, changedLines };
  } catch {
    return { status: '', diff: '', changedFiles: 0, changedLines: 0 };
  }
}

export type ReviewRunner = (prompt: string, ctx?: PiContext) => Promise<string | null>;

async function defaultReviewRunner(prompt: string, ctx?: PiContext): Promise<string | null> {
  const entry = process.env.PI_REVIEWER_BIN || process.argv[1];
  if (!entry) return null;
  const provider = typeof ctx?.model?.provider === 'string' ? ctx.model.provider : '';
  const modelId = typeof ctx?.model?.id === 'string' ? ctx.model.id : '';
  const args = [
    entry,
    '--no-session',
    '--no-tools',
    '--no-extensions',
    '--no-mcp',
    '--thinking',
    'low',
    '--print',
    ...(provider ? ['--provider', provider] : []),
    ...(modelId ? ['--model', modelId] : []),
    '--system-prompt',
    REVIEW_SYSTEM_PROMPT,
    prompt,
  ];
  return new Promise(resolve => {
    let stdout = '';
    let settled = false;
    const child = spawn(process.execPath, args, {
      cwd: ctx?.cwd || process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      const forceKill = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 3000);
      forceKill.unref();
      resolve(null);
    }, REVIEW_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (stdout.length < 2 * 1024 * 1024) stdout += chunk;
    });
    child.stderr.resume();
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code === 0 ? stdout : null);
    });
  });
}

function extractStatusPaths(status: string): string[] {
  const paths: string[] = [];
  for (const line of status.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(?:[MARCDU?!]{1,2})\s+(.+)$/);
    const raw = (m ? m[1] : trimmed).split(' -> ').pop()?.trim() ?? '';
    if (raw) paths.push(raw.replace(/^"|"$/g, ''));
  }
  return paths;
}

export function collectRelatedUnchangedFiles(
  cwd: string,
  status: string,
  touchedFiles: Set<string>,
  allFiles?: string[],
): string[] {
  const repoFiles = allFiles ?? listRepoFiles(cwd);
  if (repoFiles.length === 0) return [];
  const changed = new Set<string>([...touchedFiles, ...extractStatusPaths(status)]);
  const related = new Set<string>();
  for (const p of changed) {
    for (const sib of findSiblingFiles(p, repoFiles, changed, 5)) {
      related.add(sib);
      if (related.size >= 10) return [...related];
    }
  }
  return [...related];
}

export function createReviewer(runReview: ReviewRunner = defaultReviewRunner, getGit = collectGitContext) {
  return function reviewerExtension(pi: PiApi) {
    let originalPrompt = '';
    let startCommit = '';
    const touchedFiles = new Set<string>();
    let lastVerifySummary = '';
    let reviewCount = 0;

    pi.on('before_agent_start', async (event: BeforeAgentStartEvent, ctx?: PiContext) => {
      if (event?.messageType === 'user') {
        originalPrompt = String(event.prompt ?? '').slice(0, 3000);
        startCommit = process.env.PI_REVIEWER_DISABLE === '1' ? '' : getHeadCommit(ctx?.cwd || process.cwd());
        touchedFiles.clear();
        lastVerifySummary = '';
        reviewCount = 0;
      }
    });

    pi.on('tool_result', async (event: ToolResultEvent) => {
      if ((event.toolName === 'write' || event.toolName === 'edit') && !event.isError) {
        const p = String(event.input?.path ?? '').trim();
        if (p) touchedFiles.add(p);
        return;
      }
      if (event.toolName === 'bash') {
        const cmd = String(event.input?.command ?? '');
        if (isVerifyCommand(cmd)) {
          lastVerifySummary = extractText(event.content).slice(-1500);
        }
      }
    });

    pi.on('agent_before_settle', async (event: AgentBeforeSettleEvent, ctx?: PiContext) => {
      if (process.env.PI_REVIEWER_DISABLE === '1') return;
      if (!originalPrompt || reviewCount >= MAX_REVIEWS) return;

      const cwd = ctx?.cwd || process.cwd();
      const git = getGit(cwd, startCommit);
      if (!shouldTriggerReview({
        changedFiles: git.changedFiles,
        changedLines: git.changedLines,
        touchedCount: touchedFiles.size,
        reviewCount,
      })) {
        return;
      }

      const relatedUnchanged = collectRelatedUnchangedFiles(cwd, git.status, touchedFiles);

      const reviewInput = [
        '# Original User Request',
        originalPrompt,
        '',
        '# Changed Files',
        git.status || [...touchedFiles].join('\n') || '(unknown)',
        ...(relatedUnchanged.length
          ? ['', '# Potentially Related Unchanged Files', relatedUnchanged.join('\n')]
          : []),
        '',
        '# Git Diff (truncated)',
        git.diff || '(no git diff available)',
        '',
        '# Latest Verification Output',
        lastVerifySummary || '(no verification command recorded)',
      ].join('\n');

      const startedAt = Date.now();
      const raw = await runReview(reviewInput, ctx);
      const elapsedMs = Date.now() - startedAt;
      const parsed = raw ? parseReviewVerdict(raw) : null;
      const status = !raw
        ? 'timeout'
        : !parsed
          ? 'parse_error'
          : parsed.verdict === 'fail' && parsed.blocking_issues.length > 0
            ? 'fail'
            : 'pass';

      const logEntry = {
        type: 'custom',
        customType: 'independent-review-log',
        data: {
          status,
          elapsedMs,
          changedFiles: git.changedFiles,
          changedLines: git.changedLines,
          blockingCount: parsed?.blocking_issues.length ?? 0,
        },
      };
      const baseEntries = [...(Array.isArray(event?.entries) ? event.entries : []), logEntry];

      if (status === 'fail' && parsed) {
        reviewCount++;
        return {
          entries: [
            ...baseEntries,
            {
              type: 'custom_message',
              customType: 'independent-review',
              content:
                `[INDEPENDENT REVIEW #${reviewCount}: 完了前レビューで修正が必要な問題が見つかりました]\n` +
                parsed.blocking_issues.map((item, i) => `${i + 1}. ${item}`).join('\n') +
                '\n\n上記を修正し、テストで再確認してから完了報告してください。',
              display: true,
            },
          ],
          continue: true,
        };
      }
      return { entries: baseEntries };
    });
  };
}

export default createReviewer();
