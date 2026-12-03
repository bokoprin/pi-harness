// Generic RemoteLLM harness extension for Pi:
// 1) Stall-only loop brake (only triggers when the same command keeps producing the same outcome)
// 2) Hidden error detection when bash exits 0 (e.g. `cargo test | tail`): the result is flagged isError
// 3) Output trimming for huge logs to protect the context window

const MAX_OUTPUT_CHARS = 12_000;
const ERROR_LINE_RE = new RegExp([
  String.raw`\btest result: FAILED\b`,
  String.raw`^\s*ℹ fail [1-9]\d*\b`,
  String.raw`^\s*# fail [1-9]\d*\b`,
  String.raw`✖ failing tests`,
  String.raw`^(?:FAIL|ERROR): \S+ \(`,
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
  String.raw`(?:^|\s)error(?:\[E\d+\])?:`,
  String.raw`\b(?:FATAL EXCEPTION|Unhandled Exception|INSTALL_FAILED|Permission denied|Command failed)\b`,
  String.raw`(?:^|\s)(?:Error:|Exception:|Failure \[|does not exist|No such file or directory|cannot find|not found|Segmentation fault)`,
].join('|'), 'i');
const DISPLAY_PIPE_RE = /\s*\|\s*(?:tail|head|grep|rg|sed|awk|tee|cat|wc)\b[^|]*$/;
const REDIRECT_RE = /\s*(?:\d?>>?\s*\S+|2>&1)/g;
const ECHO_TAIL_RE = /\s*;\s*echo\b.*$/;
const SIMPLE_VERIFY = new Set([
  'cargo', 'rustc', 'npm', 'npx', 'pnpm', 'yarn', 'pytest', 'gradle', 'gradlew',
  'mvn', 'make', 'cmake', 'ctest', 'dotnet', 'adb', 'tsc', 'vitest', 'jest',
]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/;
const WRAPPER_RE = /^(?:timeout(?:\s+-[a-zA-Z]\s+\S+|\s+--\S+)*\s+\d+\S*|time|env|sudo)\s+/;
const FILE_EDIT_RE = /\b(?:sed\s+-i|python[23]?\s+-|cat\s+>|tee\s+)/;

export function commandKey(command: string): string {
  let key = command.replace(/\s+/g, ' ').trim();
  key = key.replace(ECHO_TAIL_RE, '').replace(REDIRECT_RE, '');
  for (let i = 0; i < 3; i++) key = key.replace(DISPLAY_PIPE_RE, '');
  return key.replace(/\s+/g, ' ').trim().slice(0, 180);
}

function segmentIsVerify(segment: string): boolean {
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
  return command.split(/&&|\|\||;|\n|\|/).some(segmentIsVerify);
}

export function isPassingTestOutput(raw: string): boolean {
  return /\btest result: ok\.\s*\d+\s+passed;\s*0\s+failed\b/i.test(raw)
    && !/\btest result: FAILED\b|\bcould not compile\b|\bpanicked at\b|error\[E\d+\]:/i.test(raw);
}

export function extractTimeoutSeconds(command: string): number | null {
  const m = command.match(/\btimeout(?:\s+-[a-zA-Z]\s+\S+|\s+--\S+)*\s+(\d+)([sm])?\b/);
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  return m[2] === 'm' ? n * 60 : n;
}

export function isFileEditBash(command: string): boolean {
  return FILE_EDIT_RE.test(command);
}

function extractText(content: Array<{ type: string; text?: string }> | undefined): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text as string)
    .join('\n');
}

function extractErrorLines(text: string): string[] {
  const hits: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (ERROR_LINE_RE.test(line)) {
      hits.push(line.trim().slice(0, 220));
      if (hits.length >= 5) break;
    }
  }
  return hits;
}

export default function (pi: any) {
  let lastCmd = '';
  let lastOutcomeSig = '';
  let stallCount = 0;
  const touchedFiles = new Set<string>();
  const writeCounts = new Map<string, number>();
  const callStarts = new Map<string, number>();
  let lastErrKey = '';
  let sameErrCount = 0;

  const reset = () => {
    lastCmd = '';
    lastOutcomeSig = '';
    stallCount = 0;
  };

  pi.on('agent_start', async () => {
    reset();
    touchedFiles.clear();
    writeCounts.clear();
    callStarts.clear();
    lastErrKey = '';
    sameErrCount = 0;
  });

  pi.on('tool_call', async (event: any, ctx: any) => {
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
          reason: 'ユーザーが同一結果の反復を停止しました。ここまでの結果と詰まっている点をユーザーへ報告してください。',
        };
      }
      stallCount = 0;
    }
  });

  pi.on('tool_result', async (event: any) => {
    if (event.toolName === 'write' || event.toolName === 'edit') {
      if (event.isError) return;
      reset();
      const targetPath = String(event.input?.path ?? '').trim();
      if (targetPath) touchedFiles.add(targetPath);
      if (event.toolName === 'write' && targetPath) {
        const count = (writeCounts.get(targetPath) ?? 0) + 1;
        writeCounts.set(targetPath, count);
        if (count >= 3) {
          const rawWrite = extractText(event.content);
          const hint = `[HARNESS HINT: ${targetPath} への丸ごと write が ${count} 回目です。構文崩れや別ファイルの取り違えを防ぐため、該当行を read して edit で差分修正するか、変更対象ファイルが合っているか確認してください。]`;
          return {
            content: [{ type: 'text', text: rawWrite ? `${rawWrite}\n\n${hint}` : hint }],
          };
        }
      }
      return;
    }
    if (event.toolName !== 'bash') return;
    const raw = extractText(event.content);
    const command = String(event.input?.command ?? '');
    const editing = isFileEditBash(command);
    const cmdKey = commandKey(command);
    const startKey = String(event.toolCallId || cmdKey);
    const startedAt = callStarts.get(startKey);
    callStarts.delete(startKey);
    const elapsedSec = Number.isFinite(event.durationMs)
      ? event.durationMs / 1000
      : startedAt !== undefined
        ? (Date.now() - startedAt) / 1000
        : null;
    const timeoutSec = extractTimeoutSeconds(command);
    const silentTimeout =
      !event.isError &&
      isVerifyCommand(command) &&
      timeoutSec !== null &&
      timeoutSec >= 5 &&
      elapsedSec !== null &&
      elapsedSec >= timeoutSec - 2 &&
      !isPassingTestOutput(raw);

    const errorHits = raw ? extractErrorLines(raw) : [];
    const effectiveError = Boolean(event.isError) || errorHits.length > 0 || silentTimeout;
    const hiddenFailure = !event.isError && errorHits.length > 0 && isVerifyCommand(command) && !isPassingTestOutput(raw);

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
      const tail = raw.slice(-4500);
      body = `${head}\n\n... [HARNESS: 出力 ${raw.length} 文字をコンテキスト保護のため省略] ...\n\n${tail}`;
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

    if (isVerifyCommand(command)) {
      if (!effectiveError) {
        lastErrKey = '';
        sameErrCount = 0;
        writeCounts.clear();
      } else {
        const errLine =
          errorHits[0] ||
          raw.split(/\r?\n/).find(l => /error(?:\[E\d+\])?:|FAILED|panicked/i.test(l)) ||
          '';
        const errKey = errLine.replace(/:\d+(?::\d+)?/g, '').trim().slice(0, 160);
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
