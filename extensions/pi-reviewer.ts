// Independent pre-completion reviewer extension for Pi:
// Runs a fresh-context review before settling when substantial changes were made,
// and requests one continuation with blocking issues if requirements or tests are incomplete.

import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_REVIEWS = 2;
const MAX_DIFF_CHARS = 16_000;
const REVIEW_TIMEOUT_MS = 75_000;
const VERIFY_CMD_RE = /(?:^|&&|\|\||;|\n)\s*(?:[A-Za-z_]\w*=\S+\s+)*(?:timeout\s+\S+\s+|time\s+|env\s+)?(?:\S*[\\/])?(?:cargo|rustc|npm|npx|pnpm|yarn|pytest|gradle|gradlew|mvn|make|cmake|ctest|dotnet|go|node|python[23]?)\b/i;

const REVIEW_SYSTEM_PROMPT = `You are an independent code reviewer inspecting changes in a fresh context.
Evaluate the implementation against the original user request, the git diff, and the verification output.
Only report real blocking defects (missing requirements, unimplemented behavior, failing or missing tests, broken builds, unintended destructive edits). Do NOT fail for minor style preferences.
Respond with JSON only (no markdown prose outside JSON):
{"verdict":"pass"|"fail","blocking_issues":["..."],"non_blocking_issues":["..."]}`;

export interface ReviewVerdict {
  verdict: 'pass' | 'fail';
  blocking_issues: string[];
  non_blocking_issues: string[];
}

export function parseReviewVerdict(raw: string): ReviewVerdict | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const obj = JSON.parse(match[0]);
    if (obj?.verdict !== 'pass' && obj?.verdict !== 'fail') return null;
    const toList = (v: unknown) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 8) : [];
    return {
      verdict: obj.verdict,
      blocking_issues: toList(obj.blocking_issues),
      non_blocking_issues: toList(obj.non_blocking_issues),
    };
  } catch {
    return null;
  }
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

function collectGitContext(cwd: string) {
  try {
    const status = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8', timeout: 4000 }).trim();
    const numstat = execFileSync('git', ['diff', '--numstat'], { cwd, encoding: 'utf8', timeout: 4000 }).trim();
    const diff = execFileSync('git', ['diff'], { cwd, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024 });
    const changedFiles = status ? status.split(/\r?\n/).filter(Boolean).length : 0;
    let changedLines = 0;
    for (const line of numstat.split(/\r?\n/)) {
      const [a, d] = line.split('\t');
      const add = Number.parseInt(a, 10);
      const del = Number.parseInt(d, 10);
      if (Number.isFinite(add)) changedLines += add;
      if (Number.isFinite(del)) changedLines += del;
    }
    return { status, diff: diff.slice(0, MAX_DIFF_CHARS), changedFiles, changedLines };
  } catch {
    return { status: '', diff: '', changedFiles: 0, changedLines: 0 };
  }
}

function extractText(content: Array<{ type: string; text?: string }> | undefined): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text as string)
    .join('\n');
}

export type ReviewRunner = (prompt: string, ctx: any) => Promise<string | null>;

async function defaultReviewRunner(prompt: string, ctx: any): Promise<string | null> {
  const entry = process.argv[1];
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
  try {
    const { stdout } = await execFileAsync(process.execPath, args, {
      cwd: ctx?.cwd || process.cwd(),
      timeout: REVIEW_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    });
    return stdout;
  } catch {
    return null;
  }
}

export function createReviewer(runReview: ReviewRunner = defaultReviewRunner, getGit = collectGitContext) {
  return function reviewerExtension(pi: any) {
    let originalPrompt = '';
    const touchedFiles = new Set<string>();
    let lastVerifySummary = '';
    let reviewCount = 0;

    pi.on('before_agent_start', async (event: any) => {
      if (event?.messageType === 'user') {
        originalPrompt = String(event.prompt ?? '').slice(0, 3000);
        touchedFiles.clear();
        lastVerifySummary = '';
        reviewCount = 0;
      }
    });

    pi.on('tool_result', async (event: any) => {
      if ((event.toolName === 'write' || event.toolName === 'edit') && !event.isError) {
        const p = String(event.input?.path ?? '').trim();
        if (p) touchedFiles.add(p);
        return;
      }
      if (event.toolName === 'bash') {
        const cmd = String(event.input?.command ?? '');
        if (VERIFY_CMD_RE.test(cmd)) {
          lastVerifySummary = extractText(event.content).slice(-1500);
        }
      }
    });

    pi.on('agent_before_settle', async (event: any, ctx: any) => {
      if (process.env.PI_REVIEWER_DISABLE === '1') return;
      if (!originalPrompt || reviewCount >= MAX_REVIEWS) return;

      const cwd = ctx?.cwd || process.cwd();
      const git = getGit(cwd);
      if (!shouldTriggerReview({
        changedFiles: git.changedFiles,
        changedLines: git.changedLines,
        touchedCount: touchedFiles.size,
        reviewCount,
      })) {
        return;
      }

      const reviewInput = [
        '# Original User Request',
        originalPrompt,
        '',
        '# Changed Files',
        git.status || [...touchedFiles].join('\n') || '(unknown)',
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
