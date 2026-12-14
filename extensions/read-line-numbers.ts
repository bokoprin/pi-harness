// read の結果に行番号を付ける。
// read の出力には行番号が無いため、モデルは根拠の行番号を推測で書いてしまう
// （公開 C++ リポジトリでの調査の評価では、確かめていない行番号の大半がずれていた）。
// Claude Code の Read と同じく、各行の先頭に「行番号<TAB>」を付ける。
//
// 行番号付きの表示をそのまま edit の oldText / newText に写してしまうモデルもいるため、
// すべての行に「行番号<TAB>」が付いている場合に限り、edit の実行前にその前置きを取り除く。

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const NOTE_RE = /\n\n(\[(?:Showing lines \d+-\d+ of \d+[^\]]*|\d+ more lines in file\.[^\]]*)\])$/;
const NUMBERED_LINE_RE = /^\s*\d+\t/;

export function numberLines(text: string, start: number): string {
  // 1行目だけで上限を超えた場合などの案内文には付けない。
  if (/^\[Line \d+ is /.test(text)) return text;
  let body = text;
  let note = "";
  const m = text.match(NOTE_RE);
  if (m) {
    body = text.slice(0, m.index);
    note = `\n\n${m[1]}`;
  }
  const lines = body.split("\n");
  // ファイル末尾の改行による最後の空要素は、行として数えない。
  const trailingEmpty = !note && lines.length > 1 && lines[lines.length - 1] === "";
  const count = trailingEmpty ? lines.length - 1 : lines.length;
  const out: string[] = [];
  for (let i = 0; i < count; i++) out.push(`${start + i}\t${lines[i]}`);
  if (trailingEmpty) out.push("");
  return out.join("\n") + note;
}

export function stripLineNumbers(text: string): string {
  const lines = text.split("\n");
  const nonEmpty = lines.filter(l => l.trim() !== "");
  if (nonEmpty.length === 0 || !nonEmpty.every(l => NUMBERED_LINE_RE.test(l))) return text;
  return lines.map(l => l.replace(NUMBERED_LINE_RE, "")).join("\n");
}

export default function (pi: any) {
  pi.on("tool_result", async (event: any) => {
    if (event.toolName !== "read" || event.isError || !Array.isArray(event.content)) return;
    const start = Math.max(1, Math.floor(Number(event.input?.offset)) || 1);
    let changed = false;
    const content = event.content.map((part: any) => {
      if (part?.type !== "text" || typeof part.text !== "string") return part;
      // 画像を読んだときの説明文には付けない。
      if (/^Read image file \[/.test(part.text)) return part;
      changed = true;
      return { ...part, text: numberLines(part.text, start) };
    });
    if (changed) return { content };
  });

  pi.on("tool_call", async (event: any, ctx: any) => {
    if (event.toolName !== "edit" || !Array.isArray(event.input?.edits)) return;
    let file: string | null = null;
    try {
      // 改行コードの違いは edit 側でも吸収されるので、比較は LF にそろえて行う。
      file = readFileSync(resolve(ctx?.cwd || process.cwd(), String(event.input.path ?? "")), "utf8").replace(/\r\n/g, "\n");
    } catch {
      return;
    }
    for (const edit of event.input.edits) {
      if (typeof edit?.oldText !== "string" || typeof edit?.newText !== "string") continue;
      // ファイルにそのまま存在する文字列（行番号のような列を持つデータなど）は触らない。
      if (file.includes(edit.oldText.replace(/\r\n/g, "\n"))) continue;
      const oldText = stripLineNumbers(edit.oldText);
      if (oldText === edit.oldText || !file.includes(oldText.replace(/\r\n/g, "\n"))) continue;
      // oldText に行番号が写っていた場合だけ、newText も同じ形なら取り除く。
      edit.oldText = oldText;
      edit.newText = stripLineNumbers(edit.newText);
    }
  });
}
