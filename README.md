# pi-harness

Pi coding agent（`@earendil-works/pi-coding-agent`）向けの汎用ハーネス拡張です。正常な開発作業を邪魔せず、環境の罠や明らかな空転だけを補強します。

## 主な機能

1. **終了コード 0 の隠れ失敗を `isError: true` として伝達**
   - `cargo test | tail -50` や `python3 -m unittest | tail -20` など、パイプやリダイレクトで終了コードが 0 に化けた場合でも、実行・検証コマンド（`cargo` / `npm` / `node --test` / `pytest` / `unittest` / `gradle` / `make` 等）の出力から失敗を検出して `isError: true` を返します。
   - `grep` / `cat` / `awk` / `git status` 等の閲覧系コマンドは誤検知しません。
2. **不正パスのブロック**
   - `write` / `edit` に空パスや `-1` 等の整数パスが渡された場合にブロックして正しいパス指定を促します。
3. **停滞検知と編集ヒント（非ブロッキング）**
   - 同一コマンド・同一結果が 3 回続くと `[HARNESS WARNING]`、5 回続くと確認ダイアログを出します（パイプやリダイレクトの違いは無視）。
   - 同一ファイルへの丸ごと `write` が 3 回続くと `read` + `edit` の差分編集を促します。
   - 編集を挟んでも同じエラーが 3 回解消されない場合、直近の変更ファイル一覧を添えて見直しを促します。
   - 600 秒タイムアウト時は `timeout` 付き＋対象テスト絞り込みのヒントを付けます。
4. **長文出力のコンテキスト保護**
   - 12,000 文字を超えるツール出力は先頭・末尾を残して中略します。

## 導入方法（WSL / Linux）

グローバル拡張として常時読み込む場合:

```bash
mkdir -p ~/.pi/agent/extensions
ln -sfn /mnt/c/shinsuke/app/pi-harness/extensions/pi-harness.ts ~/.pi/agent/extensions/pi-harness.ts
```

単発で試す場合:

```bash
pi --extension /mnt/c/shinsuke/app/pi-harness/extensions/pi-harness.ts
```

## 推奨 `settings.json`（Compaction モデル別設定例）

`~/.pi/agent/settings.json` に `compaction.modelOverrides` を設定すると、コンテキスト肥大化を早めに圧縮できます。

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 24000,
    "keepRecentTokens": 24000,
    "modelOverrides": {
      "qwen-gpu/qwen3.8-flash-next-ud-iq3_xxs": {
        "reserveTokens": 90000,
        "keepRecentTokens": 28000
      },
      "gpu-gemma4//home/shinsuke/llm-benchmark-setup/models/gemma-4-26B-A4B-it-qat-UD-Q4_K_XL.gguf": {
        "reserveTokens": 70000,
        "keepRecentTokens": 28000
      }
    }
  }
}
```

## テスト

```bash
npm test
```

## 独立コンテキストの完了前自動レビュー (`pi-reviewer.ts`)

まとまった実装変更（変更ファイル 2 件以上、または差分 30 行以上）の完了直前に、`agent_before_settle` フックから別プロセスの独立コンテキストで「元の依頼＋`git diff`＋直近の検証出力」を検品します。重大な抜け漏れがあれば最大 2 回まで自動で修正へ差し戻します。

```bash
ln -sfn /mnt/c/shinsuke/app/pi-harness/extensions/pi-reviewer.ts ~/.pi/agent/extensions/pi-reviewer.ts
```

無効化したい場合はシンボリックリンクを削除するか、`PI_REVIEWER_DISABLE=1` を指定してください。
