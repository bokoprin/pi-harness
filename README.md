# pi-harness

Pi coding agent（`@earendil-works/pi-coding-agent`）向けの汎用ハーネス拡張です。正常な開発作業を邪魔せず、環境の罠や明らかな空転・横展開漏れだけを補強します。

## 主な機能

1. **終了コード 0 の隠れ失敗・サイレントタイムアウトを `isError: true` として伝達**
   - `cargo test | tail -50` や `python3 -m unittest | tail -20` など、パイプやリダイレクトで終了コードが 0 に化けた場合でも、実行・検証コマンド（`cargo` / `npm` / `node --test` / `pytest` / `unittest` / `go test|build|vet` / `gradle` / `make` 等）の出力から失敗を検出して `isError: true` を返します。
   - `timeout <秒>` 指定の検証コマンドがパイプ越しに途中打ち切り（終了コード 124 が 0 に隠蔽）された場合も、経過時間から検知して `isError: true` を返します。
   - `grep` / `cat` / `awk` / `git status` 等の閲覧系コマンドや、テストが正常通過（`test result: ok` / `fail 0` / `OK` / `passed` 等）している出力は誤検知しません。
2. **不正パスのブロック**
   - `write` / `edit` に空パスや `-1` 等の整数パスが渡された場合にブロックして正しいパス指定を促します。
3. **停滞検知と編集ヒント（非ブロッキング）**
   - 同一コマンド・同一結果が 3 回続くと `[HARNESS WARNING]`、5 回続くと確認ダイアログを出します（表示用パイプやリダイレクトの違いは無視）。
   - 同一ファイルへの丸ごと `write` が 3 回続くと `read` + `edit` の差分編集を促します。
   - 編集を挟んでも同じエラーが 3 回解消されない場合、直近の変更ファイル一覧を添えて見直しを促します。
   - 600 秒タイムアウト時は `timeout` 付き＋対象テスト絞り込みのヒントを付けます。
4. **長文出力のコンテキスト保護**
   - 12,000 文字を超えるツール出力は先頭 2,500 文字・末尾 4,500 文字を残して中略します。
5. **初回リポジトリ概要注入 & 類似ファイル（横展開）通知**
   - 初回のユーザープロンプト時に、`git ls-files` の深さ 2 階層集計とワークスペース構成（`Cargo.toml` / `pnpm-workspace.yaml` / `package.json`）を `[HARNESS REPO OVERVIEW]` として非表示注入します（`PI_HARNESS_NO_OVERVIEW=1` で無効化可）。
   - `write` / `edit` 成功時に、同名・類似パスの未変更実装ファイルを `[HARNESS NOTE]` で 1 回通知し、横展開の漏れを防ぎます（`PI_HARNESS_NO_SIBLINGS=1` で無効化可）。

## 導入方法（WSL / Linux）

グローバル拡張として常時読み込む場合:

```bash
mkdir -p ~/.pi/agent/extensions
ln -sfn /path/to/pi-harness/extensions/pi-harness.ts ~/.pi/agent/extensions/pi-harness.ts
```

単発で試す場合:

```bash
pi --extension /path/to/pi-harness/extensions/pi-harness.ts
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
      "gpu-gemma4//path/to/models/gemma-4-26B-A4B-it-qat-UD-Q4_K_XL.gguf": {
        "reserveTokens": 70000,
        "keepRecentTokens": 28000
      }
    }
  }
}
```

## テスト

Node.js 22.6 以上（TypeScript の型ストリッピング対応）が必要です。

```bash
npm test
```

## 独立コンテキストの完了前自動レビュー (`pi-reviewer.ts`)

まとまった実装変更（変更ファイル 2 件以上、変更行数 30 行以上、または `write`/`edit` 対象 2 ファイル以上）の完了直前に、`agent_before_settle` フックから別プロセスの独立コンテキストで「元の依頼＋`git diff`（ステージ済み・新規ファイル含む、ロックファイル除外）＋類似未変更ファイル＋直近の検証出力」を検品します。重大な抜け漏れがあれば最大 2 回まで自動で修正へ差し戻します。

```bash
ln -sfn /path/to/pi-harness/extensions/pi-reviewer.ts ~/.pi/agent/extensions/pi-reviewer.ts
```

### 環境変数

| 変数 | 説明 |
| --- | --- |
| `PI_HARNESS_NO_OVERVIEW=1` | 初回リポジトリ概要（`[HARNESS REPO OVERVIEW]`）の注入を無効化 |
| `PI_HARNESS_NO_SIBLINGS=1` | 編集時の類似未変更ファイル通知（`[HARNESS NOTE]`）を無効化 |
| `PI_REVIEWER_DISABLE=1` | 完了前自動レビュー（`pi-reviewer.ts`）を無効化 |
| `PI_REVIEWER_BIN` | レビュー子プロセス起動時に使う Pi エントリパスを明示指定（任意） |

## 作業単位の確認と通知

追加機能はWSL上のpi 1.10.0で検証しています。両方の拡張を導入する場合は、上記の2つのリンクを設定してください。拡張は同じリポジトリの `lib/` を相対参照するので、単体コピーは避けてください。

| 設定 | 既定 | 動作 |
| --- | --- | --- |
| `PI_EXPECT_CHANGE=1` | 無効 | `pi-reviewer.ts` が終了時に今回の変更を確認できなければ、1依頼につき一度だけ確認を促す。独立レビューの無効化とは別の設定 |
| `PI_HARNESS_NO_READ_HINT=1` | 無効 | `pi-harness.ts` によるread連続失敗のヒントを抑止 |

変更を期待する依頼に限り、コマンド単位で有効にします。

```bash
PI_EXPECT_CHANGE=1 pi --no-session -p '指定された実装とテストを更新してください'
```

調査やレビューには通常の `pi` を使います。未編集の確認は文章から完了宣言を推測しません。変更不要、未完了のどちらでも報告して終了できます。再確認には追加のモデル呼び出しが発生します。

- read の失敗は別パスでも連続3回目にだけヒントを付けます。元のエラーを保ち、成功または新しいユーザー依頼でリセットします。ツールをブロックしません。
- 類似ファイルの候補と編集対象を作業ディレクトリからの相対パスで照合します。Gitのファイル一覧はNUL区切りで取得します。
- bashの長文は先頭2,500文字、末尾4,500文字のほか、中央から最大4件の異なるエラー行と周辺を残します。入力はpiから渡された範囲に限ります。
- 独立レビューには検証後のwrite、edit、一部のシェル編集を反映します。結果が古いときは `[STALE]` を付けます。テストを強制実行しません。任意スクリプト内部での変更や実際に実行されたシェル分岐までは判別できません。

### 差分の扱い

ユーザー依頼の開始時にHEADと変更済みファイルの状態を記録します。終了時には開始時点の作業ツリーと比較するため、既存の未コミット変更だけではレビューを開始しません。途中でコミットした変更と残りの未コミット変更を合わせ、既に編集中だったファイルは追加の変更だけを抽出します。インデックスを操作しません。開始から終了までの同時編集は変更者を区別できません。

- 開始時の内容保持は1ファイル256 KiB、合計4 MiBまで。大きなファイルはメタデータで比較し、安全に比較できない内容はレビューに送りません。既存変更への追編集の比較には一時ディレクトリに比較用データを書き、処理後に削除します。
- Gitで比較できない場合や変更ファイル数が2,000件を超える場合は、成功した作業ディレクトリ配下のwriteとeditを手掛かりにします。この場合、シェルだけで行った変更や同一内容の再保存は正確に判定できません。Git管理下では無視ファイルや作業ディレクトリ外の変更を対象にしません。
- レビュー本文の差分上限は16,000文字。大きな差分では省略があり、レビュー結果は全ファイルの検証を保証しません。
