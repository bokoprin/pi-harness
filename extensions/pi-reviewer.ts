// Independent pre-completion reviewer extension for Pi:
// Runs a fresh-context review before settling when substantial changes were made,
// and requests continuation with blocking issues if requirements or tests are incomplete.

import { spawn } from 'node:child_process';
import { captureBaseline, collectGitContext, type Baseline } from '../lib/changes.ts';
export { collectGitContext, getHeadCommit } from '../lib/changes.ts';
import {
  extractText,
  findSiblingFiles,
  segmentIsVerify,
  splitShellSegments,
  listRepoFiles,
  workspacePath,
  type AgentBeforeSettleEvent,
  type BeforeAgentStartEvent,
  type PiApi,
  type PiContext,
  type ToolResultEvent,
} from '../lib/shared.ts';

const MAX_REVIEWS = 2;
const REVIEW_TIMEOUT_MS = 75_000;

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
  const changed = new Set(
    [...touchedFiles, ...extractStatusPaths(status)].map(p => workspacePath(cwd, p)).filter(Boolean),
  );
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
    let base: Baseline | undefined;
    let generation = 0;
    let verifiedAt = -1;
    let reminded = false;
    let expectChange = false;
    const touchedFiles = new Set<string>();
    let lastVerifySummary = '';
    let reviewCount = 0;

    pi.on('before_agent_start', async (event: BeforeAgentStartEvent, ctx?: PiContext) => {
      if (event?.messageType === 'user') {
        originalPrompt = String(event.prompt ?? '').slice(0, 3000);
        expectChange = process.env.PI_EXPECT_CHANGE === '1';
        reminded = false;
        generation = 0;
        verifiedAt = -1;
        base =
          (expectChange || process.env.PI_REVIEWER_DISABLE !== '1') && getGit === collectGitContext
            ? captureBaseline(ctx?.cwd || process.cwd())
            : undefined;
        touchedFiles.clear();
        lastVerifySummary = '';
        reviewCount = 0;
      }
    });

    pi.on('tool_result', async (event: ToolResultEvent, ctx?: PiContext) => {
      if ((event.toolName === 'write' || event.toolName === 'edit') && !event.isError) {
        generation++;
        const p = workspacePath(ctx?.cwd || process.cwd(), String(event.input?.path ?? ''));
        if (p) touchedFiles.add(p);
        return;
      }
      if (event.toolName === 'bash') {
        const cmd = String(event.input?.command ?? '');
        for (const segment of splitShellSegments(cmd)) {
          if (segmentIsVerify(segment)) {
            verifiedAt = generation;
            lastVerifySummary = (event.isError ? '[failed] ' : '') + extractText(event.content).slice(-1500);
          } else if (
            /^\s*(?:sed\s+-i|tee|mv|cp|rm|touch|patch|git\s+(?:apply|restore|checkout))\b|(?:^|[^>])>\s*[^&\s]/.test(
              segment,
            )
          ) {
            generation++;
          }
        }
      }
    });

    pi.on('agent_before_settle', async (event: AgentBeforeSettleEvent, ctx?: PiContext) => {
      const disabled = process.env.PI_REVIEWER_DISABLE === '1';
      if (disabled && !expectChange) return;
      if (!originalPrompt || reviewCount >= MAX_REVIEWS) return;

      const cwd = ctx?.cwd || process.cwd();
      const git =
        !base && getGit === collectGitContext
          ? { available: false, changedFiles: 0, changedLines: 0, status: '', diff: '' }
          : getGit(cwd, base?.head, base);
      const observed = git.available === false ? touchedFiles.size : git.changedFiles;
      if (expectChange && !reminded && !observed && !event?.continue) {
        reminded = true;
        return {
          entries: [
            ...(event?.entries ?? []),
            {
              type: 'custom_message',
              customType: 'harness-no-change',
              display: true,
              content:
                '[HARNESS] 今回の変更を確認できませんでした。反映を確認し、変更不要または未完了ならその旨を報告してください。編集は必須ではありません。',
            },
          ],
          continue: true,
        };
      }
      if (disabled || !observed) return;
      if (
        !shouldTriggerReview({
          changedFiles: git.changedFiles,
          changedLines: git.changedLines,
          touchedCount: git.available === false ? touchedFiles.size : Math.min(git.changedFiles, touchedFiles.size),
          reviewCount,
        })
      ) {
        return;
      }

      const relatedUnchanged = collectRelatedUnchangedFiles(cwd, git.status, touchedFiles);

      const reviewInput = [
        '# Original User Request',
        originalPrompt,
        '',
        '# Changed Files',
        git.status || [...touchedFiles].join('\n') || '(unknown)',
        ...(relatedUnchanged.length ? ['', '# Potentially Related Unchanged Files', relatedUnchanged.join('\n')] : []),
        '',
        '# Git Diff (truncated)',
        git.diff || '(no git diff available)',
        '',
        '# Latest Verification Output',
        ...(verifiedAt >= 0 && generation !== verifiedAt
          ? ['[STALE] 最終編集後の検証は未確認です。以下は編集前の結果です。']
          : []),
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
