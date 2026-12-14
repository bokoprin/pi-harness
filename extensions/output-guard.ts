// モデルの異常な出力を検知して立て直す。正常な出力には何もしない。
//
// ローカルモデルで実際に起きた、次の3つを扱う。
//   1. ツール呼び出しを本文に書く：<tool_code> / <tool_response> などを本文に書き、
//      ツールの結果まで自分ででっち上げる（存在しないファイルの中身を作った例がある）。
//   2. 同じ語句の繰り返し（出力の暴走）：出力の上限まで止まらず、数分を失う。
//   3. 答えを思考欄に書き、本文が空になる。
//
// 1・2 は生成中に検知した時点で打ち切り、でっち上げ・繰り返しの部分を会話から取り除いてから、
// 正しいやり方で続けるよう1回だけ促す（1つの依頼につき最大 MAX_RETRIES 回）。
// 3 は書き直させると数分かかるので、答えらしい思考内容をそのまま本文に移す。

const MAX_RETRIES = 2;
// 生成中の検査は、新しく MIN_CHECK_STEP 文字以上増えたときだけ行う。
const MIN_CHECK_STEP = 200;

// 本文に書かれたツール呼び出しの書式（モデル固有の書式の漏れや、ツールの実行のでっち上げ）。
const FAKE_TOOL_RE =
  /<tools>|<\/tools>|<tool_code>|<\/tool_code>|<tool_response>|<\/tool_response>|<tool_call>|<\|tool_call|<tool_call\|>|<\|"\|>|<function=|^<(?:bash|read|grep|find|ls|edit|write)(?:\s[^>]*)?\/?>\s*$/m;

type Anomaly = { kind: "fake_tool" | "repetition"; index: number };

export function findFakeTool(text: string): number {
  const m = FAKE_TOOL_RE.exec(text);
  return m ? m.index : -1;
}

// 末尾 window 文字（約1分の出力）が、長さ 2〜maxUnit 文字の単位のほぼ完全な繰り返しになっていれば、
// 繰り返しが始まった位置を返す。
export function findRepetition(text: string, window = 1500, maxUnit = 80): number {
  if (text.length < window) return -1;
  const tail = text.slice(-window);
  for (let unit = 2; unit <= maxUnit; unit++) {
    let same = 0;
    for (let i = unit; i < tail.length; i++) if (tail[i] === tail[i - unit]) same++;
    if (same / (tail.length - unit) < 0.95) continue;
    // 周期が崩れる位置まで、繰り返しの始まりをさかのぼる。
    let start = text.length - window;
    while (start > 0 && text[start - 1] === text[start - 1 + unit]) start--;
    return start;
  }
  return -1;
}

export function detect(text: string): Anomaly | null {
  const fake = findFakeTool(text);
  if (fake >= 0) return { kind: "fake_tool", index: fake };
  const rep = findRepetition(text);
  if (rep >= 0) return { kind: "repetition", index: rep };
  return null;
}

// 答えを思考欄に書き、本文が空になった応答から、答えらしい部分を取り出す。
export function answerFromThinking(thinking: string): string | null {
  const lines = thinking.split("\n");
  // 先頭の "thought" や記号だけの行を落とし、最初の日本語を含む行から採用する。
  const start = lines.findIndex(l => /[぀-ヿ一-鿿]/.test(l));
  if (start < 0) return null;
  const body = lines.slice(start).join("\n").trim();
  const jp = (body.match(/[぀-ヿ一-鿿]/g) || []).length;
  const structured = /(^|\n)\s*(#{2,}|\*\*|[-*] |\d+\. |\(a\)|（a）)/.test(body);
  return body.length >= 400 && jp / body.length > 0.15 && structured ? body : null;
}

function textOf(message: any, type: "text" | "thinking"): string {
  if (!Array.isArray(message?.content)) return "";
  return message.content
    .filter((p: any) => p?.type === type)
    .map((p: any) => (type === "text" ? p.text : p.thinking) || "")
    .join("");
}

const GUIDANCE: Record<Anomaly["kind"], string> = {
  fake_tool:
    "[OUTPUT GUARD] 直前の応答は、ツールの呼び出しやその結果を本文に書いていたため打ち切り、その部分を取り除きました。" +
    "本文に書いたツールは実行されておらず、結果も実際のものではありません。" +
    "ファイルの検索や読み込みが必要なら、本文ではなくツール呼び出しとして実行してください。",
  repetition:
    "[OUTPUT GUARD] 直前の応答は同じ語句の繰り返しになったため打ち切り、繰り返しの部分を取り除きました。" +
    "同じ内容を繰り返さず、続きを簡潔に書いてください。",
};

export default function (pi: any) {
  let retries = 0;
  // 生成中の応答の検査状態
  let checkedLength = 0;
  let pending: Anomaly | null = null;
  let abortedByGuard = false;

  pi.on("before_agent_start", async (event: any) => {
    if (event?.messageType === "user") retries = 0;
  });

  pi.on("message_start", async (event: any) => {
    if (event?.message?.role !== "assistant") return;
    checkedLength = 0;
    pending = null;
    abortedByGuard = false;
  });

  pi.on("message_update", async (event: any, ctx: any) => {
    const m = event.message;
    if (m?.role !== "assistant" || pending || retries >= MAX_RETRIES) return;
    const text = textOf(m, "text");
    if (text.length - checkedLength < MIN_CHECK_STEP && !/[>|]$/.test(text)) return;
    checkedLength = text.length;
    const found = detect(text);
    if (!found) return;
    pending = found;
    abortedByGuard = true;
    ctx?.abort?.();
  });

  pi.on("message_end", async (event: any) => {
    const m = event.message;
    if (m?.role !== "assistant" || !Array.isArray(m.content)) return;
    const hasToolCall = m.content.some((p: any) => p?.type === "toolCall");
    const text = textOf(m, "text");

    // 生成の終わりに検知した場合（上限で切れた・短い応答で途中検査に掛からなかった）も同じ扱いにする。
    if (!pending && !hasToolCall && retries < MAX_RETRIES) {
      const found = detect(text);
      if (found) pending = found;
    }
    if (pending) {
      const kept = text.slice(0, pending.index).trimEnd();
      const content = [
        ...m.content.filter((p: any) => p?.type !== "text" && p?.type !== "thinking" && p?.type !== "toolCall"),
        ...(kept ? [{ type: "text", text: kept }] : []),
      ];
      return { message: { ...m, content } };
    }

    // 答えを思考欄に書き、本文が空になった場合は、答えを本文に移す。
    if (hasToolCall || text.trim()) return;
    const body = answerFromThinking(textOf(m, "thinking"));
    if (!body) return;
    return {
      message: { ...m, content: [...m.content.filter((p: any) => p?.type !== "thinking"), { type: "text", text: body }] },
    };
  });

  const followUp = () => {
    if (!pending) return null;
    const kind = pending.kind;
    pending = null;
    retries++;
    return {
      type: "custom_message",
      customType: "output-guard",
      display: true,
      content: GUIDANCE[kind],
    };
  };

  pi.on("agent_before_settle", async (event: any) => {
    if (!pending || abortedByGuard) return;
    const entry = followUp();
    if (!entry) return;
    return { entries: [...(event?.entries ?? []), entry], continue: true };
  });

  // 生成中に打ち切った場合は、実行が止まったあとに続きを促す。
  pi.on("agent_settled", async () => {
    if (!abortedByGuard || !pending) return;
    abortedByGuard = false;
    const entry = followUp();
    if (!entry) return;
    pi.sendMessage({ customType: entry.customType, content: entry.content, display: true }, { triggerTurn: true });
  });
}
