// 最終回答に書かれた根拠を、実際のソースと機械的に照合する。食い違いがあるときだけ、1回だけ差し戻す。
//
// 照合するもの
//   1. 「ファイル:行番号」：ファイルが存在するか。その行（範囲）に、近くに書かれた識別子が実在するか。
//      実在しなければ、そのファイルで識別子が実際にある行を調べて伝える。
//   2. 回答に書かれたファイルパスが存在するか（別の場所に同名のファイルがあれば伝える）。
//   3. `Class::member` の形の名前：クラスがこのコードにあるのに、メンバーが見つからないもの。
//   4. `Class::member` の形の名前のうち、今回の依頼でツールの結果に一度も出てこなかったもの
//      （読まずに書いた可能性がある）。
// 正しく根拠を書けている回答には何もしない。差し戻しは1つの依頼につき1回まで。

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";

const MAX_ITEMS = 8;
const SRC_EXT = "h|hh|hpp|hxx|c|cc|cpp|cxx|py|ts|tsx|js|mjs|java|cs|go|rs|rb|lua|kt|swift|m|mm|sh|cmake|xml|json|ui";
const CITE_RE = new RegExp(
  String.raw`([A-Za-z0-9_.\-\/]+\.(?:${SRC_EXT}))` + // path
    String.raw`(?:\s*の\s*|\s*[:：]\s*)(?:L|line\s*)?(\d+)(?:\s*(?:-|–|〜|~)\s*L?(\d+))?(?:\s*行目?)?`,
  "g",
);
const PATH_RE = new RegExp(String.raw`([A-Za-z0-9_.\-]+(?:\/[A-Za-z0-9_.\-]+)+\.(?:${SRC_EXT}))\b`, "g");
const MEMBER_RE = /\b([A-Za-z_][A-Za-z0-9_]*)::(~?[A-Za-z_][A-Za-z0-9_]*)\b/g;
const STOP_WORDS = new Set(["const", "void", "return", "this", "true", "false", "nullptr", "override", "static", "virtual", "public", "private", "class", "struct", "include"]);

function rg(cwd: string, args: string[]): string | null {
  try {
    return execFileSync("rg", args, { cwd, timeout: 8000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 4 << 20 });
  } catch (e: any) {
    // 見つからない（終了コード1）は空文字、タイムアウトなどは判定不能として null。
    return e?.status === 1 ? "" : null;
  }
}

function fileLines(path: string): string[] | null {
  try {
    if (!statSync(path).isFile()) return null;
    return readFileSync(path, "utf8").split("\n");
  } catch {
    return null;
  }
}

// 回答のパスを実在するファイルに対応付ける。見つからなければ同名のファイルを探す。
function resolvePath(cwd: string, p: string): { abs: string | null; candidates: string[] } {
  const direct = isAbsolute(p) ? p : join(cwd, p);
  if (existsSync(direct)) return { abs: direct, candidates: [] };
  const out = rg(cwd, ["--files", "--iglob", `**/${basename(p)}`]);
  const candidates = (out ?? "").split("\n").filter(Boolean).slice(0, 5);
  // 大文字・小文字やディレクトリの書き違いで、候補が1つに決まるならそれで照合する。
  return { abs: candidates.length === 1 ? join(cwd, candidates[0]) : null, candidates };
}

// 引用の行に識別子があればそれを使い、なければ直前の数行（見出しや空行の段落の区切りまで）から集める。
// 同名のファイルに対応付けたパスが、大文字・小文字の違いを超えて書き違えていれば、正しいパスを返す。
function wrongDirectory(cwd: string, written: string, abs: string): string | null {
  const actual = relative(cwd, abs);
  const w = (isAbsolute(written) ? relative(cwd, written) : written).replace(/^\.\//, "").toLowerCase();
  const a = actual.toLowerCase();
  return a === w || a.endsWith("/" + w) ? null : actual;
}

function identifiersNear(lines: string[], k: number): string[] {
  const own = collectIds(lines[k]);
  if (own.length) return own;
  const ctx: string[] = [];
  for (let i = k - 1; i >= Math.max(0, k - 5); i--) {
    if (/^\s*#/.test(lines[i])) break;
    ctx.push(lines[i]);
  }
  return collectIds(ctx.join("\n"));
}

function collectIds(ctx: string): string[] {
  const ids = new Set<string>();
  for (const m of ctx.matchAll(/`([^`\n]+)`/g)) {
    for (const t of m[1].matchAll(/[A-Za-z_][A-Za-z0-9_]{3,}/g)) {
      const w = t[0];
      if (STOP_WORDS.has(w.toLowerCase()) || new RegExp(String.raw`\.(?:${SRC_EXT})$`).test(w)) continue;
      ids.add(w);
    }
  }
  // パスの一部（ディレクトリ名やファイル名）は根拠の識別子として扱わない。
  for (const m of ctx.matchAll(PATH_RE)) for (const part of m[1].split(/[\/.]/)) ids.delete(part);
  return [...ids];
}

// start 行を含む関数の定義の行（行頭から始まり、括弧を含む行）を、上へ最大300行さかのぼって探す。
function enclosingDefinition(src: string[], start: number): string | null {
  for (let i = start - 1; i >= Math.max(0, start - 300); i--) {
    const l = src[i] ?? "";
    if (/^}/.test(l) && i < start - 1) return null; // 別の関数の終わりを越えた
    if (/^[A-Za-z_~].*\(/.test(l) && !/;\s*$/.test(l)) return l;
  }
  return null;
}

export function checkAnswer(text: string, cwd: string, seen: string): string[] {
  const problems: string[] = [];
  const lines = text.split("\n");
  const reportedPaths = new Set<string>();
  const reportedCites = new Set<string>();

  // 1. ファイル:行番号
  for (let k = 0; k < lines.length && problems.length < MAX_ITEMS; k++) {
    for (const m of lines[k].matchAll(CITE_RE)) {
      if (problems.length >= MAX_ITEMS) break;
      const [cite, path, a, b] = m;
      if (reportedCites.has(cite)) continue;
      reportedCites.add(cite);
      const { abs, candidates } = resolvePath(cwd, path);
      if (!abs) {
        reportedPaths.add(path);
        problems.push(
          candidates.length
            ? `- ${cite}：このパスは存在しません。同名のファイルの候補：${candidates.join(", ")}`
            : `- ${cite}：このファイルは見つかりません。`,
        );
        continue;
      }
      const moved = wrongDirectory(cwd, path, abs);
      if (moved) {
        reportedPaths.add(path);
        problems.push(`- ${cite}：このパスは存在しません。正しいパスは ${moved} です。`);
      }
      const src = fileLines(abs);
      if (!src) continue;
      const start = Number(a);
      const end = b ? Math.max(start, Number(b)) : start;
      const total = src.length - (src[src.length - 1] === "" ? 1 : 0);
      if (start < 1 || start > total) {
        problems.push(`- ${cite}：このファイルは ${total} 行しかありません。`);
        continue;
      }
      const ids = identifiersNear(lines, k);
      if (!ids.length) continue; // 何の根拠か書かれていなければ判定しない
      // 書かれた行（範囲）の少し前から判定する（関数名の数行下を指す書き方を許す）。
      const lo = Math.max(1, start - 10);
      const hi = b ? Math.min(end, start + 200) : start + 2;
      const window = src.slice(lo - 1, hi).join("\n");
      if (ids.some(id => window.includes(id))) continue;
      // 関数の本体の行を指している場合は、その関数の定義の行で判定する。
      const enclosing = enclosingDefinition(src, start);
      if (enclosing && ids.some(id => enclosing.includes(id))) continue;
      // 識別子が実際にある行を調べる（そのファイルで出現の少ない識別子ほど位置の手がかりになる）。
      const counts = ids.map(id => [id, src.filter(l => l.includes(id)).length] as const);
      const present = counts.filter(([, c]) => c > 0).sort((x, y) => x[1] - y[1]);
      const key = present.length ? present[0][0] : [...ids].sort((x, y) => y.length - x.length)[0];
      const found: number[] = [];
      src.forEach((l, i) => { if (found.length < 3 && l.includes(key)) found.push(i + 1); });
      const where = found.length ? `\`${key}\` は ${relative(cwd, abs)} の ${found.join(", ")} 行目にあります。` : `\`${key}\` はこのファイルにありません。`;
      problems.push(`- ${cite}：この行には ${ids.slice(0, 3).map(i => `\`${i}\``).join("・")} がありません。${where}`);
    }
  }

  // 2. 行番号の付いていないファイルパス
  for (const m of text.matchAll(PATH_RE)) {
    if (problems.length >= MAX_ITEMS) break;
    const p = m[1];
    if (reportedPaths.has(p) || /^https?:/.test(p) || p.startsWith("//")) continue;
    reportedPaths.add(p);
    const { abs, candidates } = resolvePath(cwd, p);
    if (abs) {
      const moved = wrongDirectory(cwd, p, abs);
      if (moved) problems.push(`- ${p}：このパスは存在しません。正しいパスは ${moved} です。`);
      continue;
    }
    problems.push(candidates.length ? `- ${p}：このパスは存在しません。同名のファイルの候補：${candidates.join(", ")}` : `- ${p}：このファイルは見つかりません。`);
  }

  // 3・4. Class::member
  const members = new Map<string, [string, string]>();
  for (const m of text.matchAll(MEMBER_RE)) if (!members.has(m[0])) members.set(m[0], [m[1], m[2]]);
  const unread: string[] = [];
  for (const [name, [cls, member]] of members) {
    if (problems.length >= MAX_ITEMS) break;
    if (/^(std|Qt|Q[A-Z]\w*|boost)$/.test(cls)) continue; // 外部ライブラリ
    const clsHits = rg(cwd, ["-l", "-w", "-F", "--max-count", "1", "--", cls, "."]);
    if (clsHits === null || clsHits === "") continue; // このコードのクラスでなければ判定しない
    const memberName = member.replace(/^~/, "");
    const memberHits = rg(cwd, ["-l", "-w", "-F", "--max-count", "1", "--", memberName, "."]);
    if (memberHits === "") {
      problems.push(`- \`${name}\`：\`${memberName}\` という名前はこのコードに見つかりません。`);
      continue;
    }
    if (!seen.includes(name) && !(seen.includes(cls) && seen.includes(memberName))) unread.push(name);
  }
  if (unread.length && problems.length < MAX_ITEMS) {
    problems.push(`- 次の名前は、今回の調査のツール結果に一度も出ていません（読まずに書いた可能性があります）：${unread.slice(0, 6).map(u => `\`${u}\``).join(", ")}`);
  }
  return problems;
}

function textOf(m: any): string {
  if (typeof m?.content === "string") return m.content;
  if (!Array.isArray(m?.content)) return "";
  return m.content.filter((p: any) => p?.type === "text").map((p: any) => p.text || "").join("\n");
}

export default function (pi: any) {
  let nudged = false;
  pi.on("before_agent_start", async (event: any) => {
    if (event?.messageType === "user") nudged = false;
  });

  pi.on("agent_before_settle", async (event: any, ctx: any) => {
    if (nudged || event?.outcome !== "completed") return;
    const messages: any[] = event.context?.contextMessages ?? [];
    const last = [...messages].reverse().find(m => m?.role === "assistant");
    if (!last || (Array.isArray(last.content) && last.content.some((p: any) => p?.type === "toolCall"))) return;
    const text = textOf(last).trim();
    if (!text) return;
    // 今回の依頼（最後のユーザー入力）以降のツール結果と、ユーザー入力の文面を「確認済み」とみなす。
    let from = 0;
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === "user") { from = i; break; }
    const seen = messages.slice(from).filter(m => m?.role === "toolResult" || m?.role === "user").map(textOf).join("\n");
    const cwd = ctx?.cwd || process.cwd();
    let problems: string[];
    try {
      problems = checkAnswer(text, cwd, seen);
    } catch {
      return;
    }
    if (!problems.length) return;
    nudged = true;
    const content =
      "[CITATION CHECK] 回答の根拠をソースと照合したところ、次の点が食い違っています。\n" +
      problems.join("\n") +
      "\n該当箇所をツールで確認し、必要なら回答を直して、最終回答全体を出し直してください。確認できない点は「未確認」と書いてください。" +
      "\nこの点検は自動で行っているものです。この点検への返事やお礼は書かず、利用者への回答だけを書いてください。";
    return {
      entries: [...(event.entries ?? []), { type: "custom_message", customType: "citation-check", content, display: true }],
      continue: true,
    };
  });
}
