// Generic RemoteLLM harness extension for Pi:
// 1) Stall-only loop brake (only triggers when the same command keeps producing the same outcome)
// 2) Hidden error & silent timeout detection when bash exits 0 (e.g. `cargo test | tail`): flagged isError
// 3) Output trimming for huge logs to protect the context window
// 4) Lightweight repo overview on first prompt + sibling file hints on write/edit

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  extractText,
  extractTimeoutSeconds,
  findSiblingFiles,
  isVerifyCommand,
  listRepoFiles,
  normalizeRelPath,
  workspacePath,
  type BeforeAgentStartEvent,
  type PiApi,
  type PiContext,
  type ToolCallEvent,
  type ToolResultEvent,
} from '../lib/shared.ts';

export { extractTimeoutSeconds, findSiblingFiles, isVerifyCommand, listRepoFiles };

const MAX_OUTPUT_CHARS = 12_000;
const PASS_SUMMARY_TAIL_CHARS = 4_000;

const STRONG_ERROR_LINE_RE = new RegExp(
  [
    String.raw`\btest result: FAILED\b`,
    String.raw`^\s*ℹ fail [1-9]\d*\b`,
    String.raw`^\s*# fail [1-9]\d*\b`,
    String.raw`✖ failing tests`,
    String.raw`^(?:FAIL|ERROR): \S+ \(`,
    String.raw`^FAIL\t\S+`,
    String.raw`^FAILED(?: \(|\s+\S+::)`,
    String.raw`^=+ .*\b[1-9]\d* (?:failed|error)`,
    String.raw`\bTests:\s+.*\b[1-9]\d* failed\b`,
    String.raw`\bnpm ERR!`,
    String.raw`^\s*(?:exit|code|status|rc)\s*[=:]\s*[1-9]\d*\s*$`,
    String.raw`\bcould not compile\b`,
    String.raw`\bpanicked at\b`,
    String.raw`thread '[^']+' panicked`,
    String.raw`:\s*command not found\b`,
    String.raw`\bCommand timed out\b`,
    String.raw`\btimed out after\b`,
    String.raw`(?:^|\s)error\[E\d+\]:`,
    String.raw`\b(?:FATAL EXCEPTION|Unhandled Exception|INSTALL_FAILED|Permission denied|Command failed|Segmentation fault)\b`,
  ].join('|'),
  'i',
);

const WEAK_ERROR_LINE_RE = new RegExp(
  [
    String.raw`(?:^|\s)error:`,
    String.raw`(?:^|\s)(?:Error:|Exception:|Failure \[|does not exist|No such file or directory|cannot find|not found)`,
  ].join('|'),
  'i',
);

const DISPLAY_PIPE_RE = /\s*\|\s*(?:tail|head|grep|rg|sed|awk|tee|cat|wc)\b[^|]*$/;
const REDIRECT_RE = /\s*(?:\d?>>?\s*\S+|2>&1)/g;
const ECHO_TAIL_RE = /\s*;\s*echo\b.*$/;
const FILE_EDIT_STRONG_RE = /\b(?:sed\s+-i|python[23]?\s+-(?:\s|$|<<)|cat\s+>)/;
const TEE_RE = /\btee\s+/;

export function commandKey(command: string): string {
  let key = command.replace(/\s+/g, ' ').trim();
  key = key.replace(ECHO_TAIL_RE, '').replace(REDIRECT_RE, '');
  for (let i = 0; i < 3; i++) key = key.replace(DISPLAY_PIPE_RE, '');
  return key.replace(/\s+/g, ' ').trim().slice(0, 180);
}

function matchesPassingSummary(raw: string): boolean {
  const tail = raw.length > PASS_SUMMARY_TAIL_CHARS ? raw.slice(-PASS_SUMMARY_TAIL_CHARS) : raw;
  if (/\btest result: ok\.\s*\d+\s+passed;\s*0\s+failed\b/i.test(tail)) return true;
  if (/^\s*(?:ℹ|#)\s*fail\s+0\b/m.test(tail) && /^\s*(?:ℹ|#)\s*(?:pass|tests)\s+\d+\b/m.test(tail)) return true;
  if (/^Ran \d+ tests? in [\d.]+s\b/m.test(tail) && /^OK(?:\s|\(|$)/m.test(tail)) return true;
  if (/^=+ .*\b\d+ passed\b.*=+$/im.test(tail) && !/^=+ .*\b\d+ (?:failed|error)/im.test(tail)) return true;
  if (/^ok\s+\S+\s+[\d.]+s\b/m.test(tail)) return true;
  if (/\bTests:\s+(?:.*\b0 failed\b|\d+ passed,\s*\d+ total)\b/i.test(tail)) return true;
  return false;
}

function scanOutput(raw: string): { passing: boolean; errorHits: string[] } {
  if (!raw) return { passing: false, errorHits: [] };
  const strongHits: string[] = [];
  const allHits: string[] = [];
  let hasStrong = false;

  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (STRONG_ERROR_LINE_RE.test(line)) {
      hasStrong = true;
      const trimmed = line.trim().slice(0, 220);
      if (strongHits.length < 5) strongHits.push(trimmed);
      if (allHits.length < 5) allHits.push(trimmed);
      if (strongHits.length >= 5 && allHits.length >= 5) break;
    } else if (allHits.length < 5 && WEAK_ERROR_LINE_RE.test(line)) {
      allHits.push(line.trim().slice(0, 220));
    }
  }

  const passing = !hasStrong && matchesPassingSummary(raw);
  return { passing, errorHits: passing ? strongHits : allHits };
}

export function isPassingTestOutput(raw: string): boolean {
  return scanOutput(raw).passing;
}

export function isFileEditBash(command: string): boolean {
  if (FILE_EDIT_STRONG_RE.test(command)) return true;
  return TEE_RE.test(command) && !isVerifyCommand(command);
}

export function buildRepoOverview(cwd: string, files?: string[]): string {
  const all = files ?? listRepoFiles(cwd);
  if (all.length === 0) return '';

  const counts = new Map<string, number>();
  for (const raw of all) {
    const rel = normalizeRelPath(raw);
    const parts = rel.split('/');
    let bucket: string;
    if (parts.length <= 1) bucket = './';
    else if (parts.length === 2) bucket = `${parts[0]}/`;
    else bucket = `${parts[0]}/${parts[1]}/`;
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }

  const dirs = [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(0, 35)
    .map(([dir, n]) => `  ${dir} (${n} ${n === 1 ? 'file' : 'files'})`);

  const wsLines: string[] = [];
  const cargoPath = join(cwd, 'Cargo.toml');
  if (existsSync(cargoPath)) {
    try {
      const cargo = readFileSync(cargoPath, 'utf8');
      const idx = cargo.indexOf('[workspace]');
      if (idx >= 0) {
        const snippet = cargo
          .slice(idx)
          .split(/\r?\n/)
          .slice(0, 8)
          .map(l => l.trimEnd())
          .filter(Boolean);
        if (snippet.length) wsLines.push(`Cargo workspace: ${snippet.join(' | ')}`);
      }
    } catch {}
  }
  const pnpmWsPath = join(cwd, 'pnpm-workspace.yaml');
  if (existsSync(pnpmWsPath)) {
    try {
      const snippet = readFileSync(pnpmWsPath, 'utf8')
        .split(/\r?\n/)
        .slice(0, 8)
        .map(l => l.trim())
        .filter(Boolean);
      if (snippet.length) wsLines.push(`pnpm-workspace: ${snippet.join(' | ')}`);
    } catch {}
  }
  const pkgPath = join(cwd, 'package.json');
  if (existsSync(pkgPath) && wsLines.length === 0) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (pkg?.workspaces) {
        wsLines.push(`package.json workspaces: ${JSON.stringify(pkg.workspaces).slice(0, 160)}`);
      }
    } catch {}
  }

  return [
    `[HARNESS REPO OVERVIEW] (${all.length} tracked files)`,
    ...dirs,
    ...(wsLines.length ? ['Workspace:', ...wsLines.map(l => `  ${l}`)] : []),
    'Note: Check whether similar modules or parallel implementations exist across other directories or workspace packages before editing.',
  ].join('\n');
}

export default function (pi: PiApi) {
  let lastCmd = '';
  let lastOutcomeSig = '';
  let stallCount = 0;
  let readFailures = 0;
  const touchedFiles = new Set<string>();
  const writeCounts = new Map<string, number>();
  const callStarts = new Map<string, number>();
  let lastErrKey = '';
  let sameErrCount = 0;
  let overviewInjected = false;
  let cachedRepoFiles: string[] | null = null;
  let cachedRepoFileSet: Set<string> | null = null;
  const notifiedSiblings = new Set<string>();

  const ensureRepoFiles = (cwd: string): string[] => {
    if (!cachedRepoFiles) {
      cachedRepoFiles = listRepoFiles(cwd);
      cachedRepoFileSet = new Set(cachedRepoFiles.map(normalizeRelPath));
    }
    return cachedRepoFiles;
  };

  const reset = () => {
    lastCmd = '';
    lastOutcomeSig = '';
    stallCount = 0;
  };

  pi.on('before_agent_start', async (event: BeforeAgentStartEvent, ctx?: PiContext) => {
    if (event?.messageType !== 'user') return;
    readFailures = 0;
    notifiedSiblings.clear();

    if (process.env.PI_HARNESS_NO_OVERVIEW === '1' || overviewInjected) return;
    const cwd = ctx?.cwd || process.cwd();
    const overview = buildRepoOverview(cwd, ensureRepoFiles(cwd));
    if (!overview) return;
    overviewInjected = true;
    return {
      message: {
        customType: 'repo-overview',
        content: overview,
        display: false,
      },
    };
  });

  pi.on('agent_start', async () => {
    reset();
    touchedFiles.clear();
    writeCounts.clear();
    callStarts.clear();
    lastErrKey = '';
    sameErrCount = 0;
  });

  pi.on('tool_call', async (event: ToolCallEvent, ctx?: PiContext) => {
    if (event.toolName === 'write' || event.toolName === 'edit') {
      const targetPath = String(event.input?.path ?? '').trim();
      if (!targetPath || /^-?\d+$/.test(targetPath)) {
        return {
          block: true,
          reason: `不正なファイルパス（${targetPath || '空'}）です。正しいファイルパスを指定してください。`,
        };
      }
      reset();
      return;
    }
    if (event.toolName !== 'bash') return;

    const command = String(event.input?.command ?? '');
    if (isFileEditBash(command)) {
      reset();
      return;
    }
    const cmdKey = commandKey(command);
    callStarts.set(String(event.toolCallId || cmdKey), Date.now());
    if (stallCount >= 5 && cmdKey === lastCmd && ctx?.ui?.confirm) {
      const allowed = await ctx.ui.confirm(
        'ハーネス: 同一結果の反復を検出しました',
        `同じコマンドで同じ結果が ${stallCount} 回連続しています。\nコマンド: ${cmdKey}\n\nこのまま続行しますか？`,
      );
      if (!allowed) {
        return {
          block: true,
          reason:
            'ユーザーが同一結果の反復を停止しました。ここまでの結果と詰まっている点をユーザーへ報告してください。',
        };
      }
      stallCount = 0;
    }
  });

  pi.on('tool_result', async (event: ToolResultEvent, ctx?: PiContext) => {
    if (event.toolName === 'read') {
      readFailures = event.isError ? readFailures + 1 : 0;
      if (readFailures !== 3 || process.env.PI_HARNESS_NO_READ_HINT === '1') return;
      return {
        content: [
          ...(event.content ?? []),
          {
            type: 'text',
            text: '[HARNESS HINT] read が3回連続で失敗しました。作業ディレクトリと実在するパスを確認してください。',
          },
        ],
      };
    }
    if (event.toolName === 'write' || event.toolName === 'edit') {
      if (event.isError) return;
      reset();
      const targetPath = workspacePath(ctx?.cwd || process.cwd(), String(event.input?.path ?? ''));
      if (targetPath) {
        touchedFiles.add(targetPath);
        if (event.toolName === 'write' && cachedRepoFiles && cachedRepoFileSet) {
          const norm = normalizeRelPath(targetPath);
          if (norm && !cachedRepoFileSet.has(norm)) {
            cachedRepoFileSet.add(norm);
            cachedRepoFiles.push(norm);
          }
        }
      }

      const hints: string[] = [];
      if (event.toolName === 'write' && targetPath) {
        const count = (writeCounts.get(targetPath) ?? 0) + 1;
        writeCounts.set(targetPath, count);
        if (count >= 3) {
          hints.push(
            `[HARNESS HINT: ${targetPath} への丸ごと write が ${count} 回目です。構文崩れや別ファイルの取り違えを防ぐため、該当行を read して edit で差分修正するか、変更対象ファイルが合っているか確認してください。]`,
          );
        }
      }
      if (targetPath && process.env.PI_HARNESS_NO_SIBLINGS !== '1') {
        const siblings = findSiblingFiles(targetPath, ensureRepoFiles(ctx?.cwd || process.cwd()), touchedFiles).filter(
          f => !notifiedSiblings.has(f),
        );
        if (siblings.length > 0) {
          siblings.forEach(f => notifiedSiblings.add(f));
          hints.push(
            '[HARNESS NOTE: 類似パスの未変更ファイルがあります（横展開の漏れがないか確認してください）:\n' +
              siblings.map(f => `- ${f}`).join('\n') +
              ']',
          );
        }
      }
      if (hints.length > 0) {
        const rawWrite = extractText(event.content);
        const joined = hints.join('\n\n');
        return {
          content: [{ type: 'text', text: rawWrite ? `${rawWrite}\n\n${joined}` : joined }],
        };
      }
      return;
    }
    if (event.toolName !== 'bash') return;
    const raw = extractText(event.content);
    const command = String(event.input?.command ?? '');
    const editing = isFileEditBash(command);
    const verify = isVerifyCommand(command);
    const cmdKey = commandKey(command);
    const startKey = String(event.toolCallId || cmdKey);
    const startedAt = callStarts.get(startKey);
    callStarts.delete(startKey);
    const elapsedSec = Number.isFinite(event.durationMs)
      ? (event.durationMs as number) / 1000
      : startedAt !== undefined
        ? (Date.now() - startedAt) / 1000
        : null;
    const timeoutSec = extractTimeoutSeconds(command);
    const { passing, errorHits } = scanOutput(raw);
    const silentTimeout =
      !event.isError &&
      verify &&
      timeoutSec !== null &&
      timeoutSec >= 5 &&
      elapsedSec !== null &&
      elapsedSec >= timeoutSec - 2 &&
      !passing;

    const effectiveError = Boolean(event.isError) || errorHits.length > 0 || silentTimeout;
    const hiddenFailure = !event.isError && errorHits.length > 0 && verify && !passing;

    if (editing) {
      reset();
    } else {
      const outcomeSig = `${effectiveError}|${errorHits[0] || raw.trim().slice(-200)}`;
      if (cmdKey && cmdKey === lastCmd && outcomeSig === lastOutcomeSig) {
        stallCount++;
      } else {
        lastCmd = cmdKey;
        lastOutcomeSig = outcomeSig;
        stallCount = 1;
      }
    }

    if (!raw && !silentTimeout) return;

    const prefixes: string[] = [];
    const suffixes: string[] = [];
    let body = raw;

    if (silentTimeout) {
      prefixes.push(
        `[HARNESS: timeout ${timeoutSec}秒で途中打ち切りされた可能性が高いです（パイプにより終了コード 124 が 0 になっています）。対象テストを絞るか実行条件を見直してください]`,
      );
    }

    if (hiddenFailure) {
      prefixes.push(
        '[HARNESS: 終了コードは 0 でしたが、出力内に失敗が含まれています。失敗として扱い、原因を確認してください]\n' +
          errorHits.map(l => `- ${l}`).join('\n'),
      );
    }

    if (raw.length > MAX_OUTPUT_CHARS) {
      const head = raw.slice(0, 2500);
      const middle = raw.slice(2500, -4500).split(/\r?\n/);
      const snippets: string[] = [];
      const found = new Set<string>();
      // Unique strong diagnostics take precedence over weak matches. Keep a
      // bounded amount of surrounding context even on nonzero exits.
      for (const re of [STRONG_ERROR_LINE_RE, WEAK_ERROR_LINE_RE]) {
        for (let i = 0; i < middle.length && snippets.length < 4; i++) {
          const line = middle[i];
          const key = line.trim().slice(0, 220);
          if (!re.test(line) || found.has(key)) continue;
          found.add(key);
          snippets.push(
            [middle[i - 1]?.slice(-90), line.slice(0, 300), middle[i + 1]?.slice(0, 120)].filter(Boolean).join('\n'),
          );
        }
      }
      const tail = raw.slice(-4500);
      body = `${head}\n\n... [HARNESS: 出力 ${raw.length} 文字をコンテキスト保護のため省略] ...\n${snippets.join('\n...\n')}\n${tail}`;
    }

    if (effectiveError && /Command timed out after \d+ seconds/i.test(raw)) {
      suffixes.push(
        '[HARNESS HINT: 長時間のタイムアウトを検出しました。次回は `timeout <秒>` で上限を付け、対象テストを絞って（例: `cargo test <テスト名> -- --nocapture`）停止箇所を切り分けてください。]',
      );
    }

    if (stallCount >= 3) {
      suffixes.push(
        `[HARNESS WARNING: 直前と同じコマンドで同じ結果が ${stallCount} 回連続しています。同じやり方を繰り返さず、別の確認方法や修正に切り替えてください。]`,
      );
    }

    if (verify) {
      if (!effectiveError) {
        lastErrKey = '';
        sameErrCount = 0;
        writeCounts.clear();
      } else {
        const errLine =
          errorHits[0] || raw.split(/\r?\n/).find(l => /error(?:\[E\d+\])?:|FAILED|panicked/i.test(l)) || '';
        const errKey = errLine
          .replace(/:\d+(?::\d+)?/g, '')
          .trim()
          .slice(0, 160);
        if (errKey && errKey === lastErrKey) {
          sameErrCount++;
        } else {
          lastErrKey = errKey;
          sameErrCount = errKey ? 1 : 0;
        }
        if (sameErrCount >= 3 && stallCount < 3) {
          const touchedList = [...touchedFiles].slice(-8).join(', ') || 'なし';
          suffixes.push(
            `[HARNESS HINT: 編集を挟んでも同じエラーが ${sameErrCount} 回解消されていません。ここまで変更したファイル: ${touchedList}。修正対象ファイル（未変更の本体ファイルがないか）やアプローチを見直してください。]`,
          );
        }
      }
    }

    if (!hiddenFailure && !silentTimeout && !prefixes.length && !suffixes.length && body === raw) return;

    const combined = [...prefixes, body, ...suffixes].filter(Boolean).join('\n\n');
    return {
      content: [{ type: 'text', text: combined }],
      ...(hiddenFailure || silentTimeout ? { isError: true } : {}),
    };
  });
}
