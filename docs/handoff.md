# 開発引継ぎメモ

作業を終了・中断するたびに、最新の状況をここへ追記する。古い記録は消さず、日付の見出しで新旧を分ける。

## 2026-12-28 認証の共通契約（#23）と runtime・共通 MCP App adapter（#24）

依頼元: agent-messenger の sam（2026-12-28T12:04Z の指示）。対象 repo は `unagents/kuroco`。

### 状態（この記録の時点）

| issue | branch | worktree | PR | 状態 |
|---|---|---|---|---|
| #23 | `feat/23-auth-contract` | `.git/kuroco-logs/auth23-wt` | #27（base `develop`、head `c95433a`） | OPEN。未 merge |
| #24 | `feat/24-auth-runtime` | `.git/kuroco-logs/auth24-wt` | #28（base `develop`、コードの head `6bc0b15`。この文書の commit がその後に 1 つ乗る） | OPEN。未 merge |

- #24 の branch は #23 の branch の上に積んである。#27 が merge されるまで、#28 の差分には #23 の commit（`0219508`、`c95433a`）が含まれる。
- レビューは受けていない。merge はしていない。

### 実施内容

- #23: `@kuroco/contract` に認証の型・検査・合成 fixture と `docs/auth-contract.md` を追加。保護 store の読み取りを model instance ごとの束縛にした。
- #24:
  - `kuroco.agents[name].auth`（`schema` / `status()` / `authenticate(input, interaction)`）を `AgentInfo` へ追加。
  - `loadAgent` は `auth` 宣言を台帳へ写すだけで、認証を始めない（`Promise<void>` のまま）。
  - 保護 store `<baseDir>/.kuroco/auth/<agent>.json`（dir 0700・file 0600、暗号化なし）。
  - 試行は配置先 + agent ごとに同時に 1 つ、既定の期限 10 分。
  - 共通 MCP App adapter: subpath `@kuroco/runtime/mcp-app` の `createAuthMcpApp`。独立した MCP server ではない。tool は `kuroco_auth_status` / `kuroco_auth_start` / `kuroco_auth_respond` / `kuroco_auth_cancel`、resource は `ui://kuroco/auth`。
  - `@kuroco/runtime` の実行時 export は `kuroco` だけのまま（最初に `index.ts` へ足した export は、公開入口の試験に抵触したので戻し、subpath にした）。
  - 受入の `@kuroco/contract` 公開 export の期待を、#23 で足した認証の export を含む 13 個へ更新（`acceptance/host-public.mjs`、`acceptance/public-asset.mjs`）。更新前は、この検査が #23 の変更で落ちていた。
  - `docs/auth-contract.md` の 11 節に実装を記載。

### 変更ファイル（#24、commit `6bc0b15`）

`acceptance/host-public.mjs`、`acceptance/public-asset.mjs`、`docs/auth-contract.md`、`packages/runtime/package.json`、`packages/runtime/src/auth.ts`（新規）、`packages/runtime/src/mcp-app.ts`（新規）、`packages/runtime/src/mcp-app-html.ts`（新規）、`packages/runtime/src/sdk.ts`、`packages/runtime/test/auth.ts`（新規）。

### 検証（ローカル、`auth24-wt`、2026-12-28）

実施して通った物（commit 前の作業ツリーで実行。その後の変更は `docs/auth-contract.md` とこの文書だけで、commit 後の再実行はしていない）:

- `npm run typecheck`: exit 0
- `npm run test:node` / `npm run test:bun`: exit 0（認証の runtime 試験 10/10）
- `npm run acceptance`: PASS（node 50/50、public-node 12/12、bun-standalone 50/50、public-bun-standalone 12/12）
- `npm run acceptance:mutation`: PASS
- subpath `@kuroco/runtime/mcp-app` の import
- commit 差分の秘密の簡易検査（`sk-` / `ghp_` / PRIVATE KEY の pattern）: 0 件

未実施・未検証:

- 実 Host（Bantou / CodeGraph）・実 OAuth・実 CLI での実測。試験は合成 fixture だけ。
- 共通 MCP App の HTML（`mcp-app-html.ts`）を実 Host の MCP Apps 実装で表示する確認。HTML は自動試験でも画面として動かしていない。
- runtime 側の試験（`packages/runtime/test/auth.ts`）に CLI spawn 型の fixture は無い（spawn を使う fixture は contract 側の試験だけ）。
- Windows での保護 store（権限の検査をしない実装）。
- GitHub Actions は使っていない（指示どおり）。

### 残作業・阻害要因

- #27 → #28 の順でレビューと merge（判断は依頼元）。
- Bantou / CodeGraph 側での受入（固定 SHA と型を sam 経由で報告する）。
- 未確定の項目は `docs/auth-contract.md` の 10 節（保護 store の暗号化の要否、試行の期限を設定する公開の口、実 Host との適合）。
- この引継ぎ文書は `feat/24-auth-runtime` にだけある。`develop` へは #28 の merge で入る。

### 再開の手順

1. `cd .git/kuroco-logs/auth24-wt`（branch `feat/24-auth-runtime`）。`git status` と `gh pr view 28 --repo unagents/kuroco` で状態を確認する。
2. レビューの指摘があれば、この worktree で直し、`npm run typecheck && npm run test:node && npm run test:bun && npm run acceptance && npm run acceptance:mutation` を通してから push する。
3. #27 が先に merge されたら、`feat/24-auth-runtime` を `develop` へ rebase し、同じ検査を回す。
4. agent-messenger の未読（sam）を確認する。

## 2026-12-28 追記（最新）: CLI spawn 型の runtime 試験と、Host 表示用の値と model / ledger 向け応答の分離（#24）

上の節は commit `295e96f` 時点の記録（古い状態）。この節が最新で、食い違う所はこの節を正とする。

### 状態（この追記の時点）

- branch `feat/24-auth-runtime`（worktree `.git/kuroco-logs/auth24-wt`）、PR #28（base `develop`、未 merge、レビュー未受領）。この追記は `295e96f` の次の commit に入る。
- 依頼元: sam / sam-http（agent-messenger）。sam-http の 13:03Z の指示は「Host に表示する値と model に渡す通常応答を分離し、秘密値の model / ledger 漏れを防ぐ正式経路を定義・隔離検証する。CodeGraph#34 と Bantou#143 は同じ型を消費し、別の試行状態の実装は禁止」。
- codegraph #34 の担当（peer `p33xs64h`）から adapter の入口・import・表示用の経路の質問があり、回答済み（分離は未 push と伝えた時点の回答）。

### 実施内容

- runtime 側の試験へ CLI spawn 型の fixture を追加（上の節の「未実施」にあった項目を解消）。完走・対話なしの既定での未対応・取消での process 停止と非保存を検査する。
- 共通 MCP App adapter の結果を 2 経路に分離した。
  - 通常応答（`content` / `structuredContent`）: agent 名・状態・対話の種類・失敗の code と分類だけ。許可した項目だけを写す方式。
  - 表示用の値（`_meta['kuroco/auth/view']`、`AUTH_APP_HOST_VIEW_META_KEY`）: `attemptId` / `requestId`・認可 URL・device code・`status` の全体・失敗の文面・宣言。画面（`mcp-app-html.ts`）はここだけを読む。
  - Host 用の補助を `@kuroco/runtime/mcp-app` へ追加: `authAppHostView`、`authAppModelResult`（`_meta` を落とす）、`authAppLedgerArguments`（`values` / `response` の中身を落とす）。
- `docs/auth-contract.md` の 11 節を分離後の形へ更新。

### 変更ファイル（この追記の commit）

`docs/auth-contract.md`、`docs/handoff.md`、`packages/runtime/src/mcp-app.ts`、`packages/runtime/src/mcp-app-html.ts`、`packages/runtime/test/auth.ts`。

### 検証（ローカル、`auth24-wt`、2026-12-28）

実施して通った物（この文書の追記前の作業ツリーで実行。その後の変更はこの文書だけ）:

- `npm run typecheck`: exit 0
- `npm run test:node` / `npm run test:bun`: exit 0（認証の runtime 試験 13/13。内訳の追加は CLI spawn 型 2 件と分離の隔離 1 件）
- `npm run acceptance`: PASS
- `npm run acceptance:mutation`: PASS
- 試験後に CLI fixture の残留 process が無いこと（`pgrep`）

未実施・未検証:

- 実 Host（Bantou / CodeGraph）・実 OAuth・実 CLI での実測。試験は合成 fixture だけ。
- 実 Host の MCP Apps 実装が、tool 結果の `_meta` を画面へ渡し、model と ledger へ渡さないこと。分離は Host がこの前提を守る時だけ成り立つ。隔離の試験は `authAppModelResult` / `authAppLedgerArguments` を通した物だけを見ている。
- 共通 MCP App の HTML を画面として動かす確認（自動試験でも実 Host でも未実施）。`_meta` を読む変更後の HTML も同じく未実行。
- Windows での保護 store。
- GitHub Actions は使っていない。

### 残作業・阻害要因

- #27 → #28 の順でレビューと merge（判断は依頼元）。
- CodeGraph#34 / Bantou#143 側での受入。Host が `_meta` を model / ledger へ渡さない実装になっているかは各 Host 側の確認が要る。
- sam へ判断を依頼中: 保護 store の暗号化の要否、試行の期限を設定する公開の口、merge 順とレビュー担当。返信は未受領。
- `kuroco_auth_status` は model からも見える tool で、その結果の `_meta` に宣言（`schema`）が載る。宣言は秘密ではないが、Host が `_meta` を model へ渡す実装だと model へ届く。

### 再開の手順

1. `cd .git/kuroco-logs/auth24-wt`。`git status`、`git log --oneline -3`、`gh pr view 28 --repo unagents/kuroco` で状態を確認する。
2. agent-messenger の未読（sam / sam-http / `p33xs64h`）を確認する。push 後の SHA を sam と `p33xs64h` へ送ったかを、会話の記録で確認する（この文書の commit 時点では未送信）。
3. 指摘があればこの worktree で直し、`npm run typecheck && npm run test:node && npm run test:bun && npm run acceptance && npm run acceptance:mutation` を通してから push する。
4. #27 が先に merge されたら `feat/24-auth-runtime` を `develop` へ rebase し、同じ検査を回す。

### 追記（2026-12-28、`cac9c54` の push 後）

- 上の「再開の手順」2 の「未送信」は古い状態。`cac9c54` の push 後に、sam と `p33xs64h`（codegraph #34 担当）へ SHA と内容を agent-messenger で送信済み。どちらも返信は未受領。
- 両者へ伝えた head は `cac9c54`。この追記の commit はその上に載る文書だけの変更で、コードと `docs/auth-contract.md` は `cac9c54` と同じ。
- この追記の commit の後に検査は再実行していない（変更はこの文書だけ）。

### 追記（2026-12-28、`d9fd662` の push 後。この節が最新）

- bantou #183 の担当（peer `JAI280-TUI`、MCP Apps の host 側）から、`createAuthMcpApp` の型・Host との境界・完了と取消の通知・Host 限定 data について問い合わせがあり、agent-messenger で回答済み。返信は未受領。
- 回答で伝えた事（相手の前提と合わない点を含む）:
  - 相手が見ていた `295e96f` は古い形。読む先は `feat/24-auth-runtime` の `d9fd662`（コードは `cac9c54` と同じ）。
  - Host が実装して渡す関数は無い。渡すのは `source`（`agents[name].auth`）と `options.supports` だけ。`AuthInteraction` は adapter が試行ごとに内部で作る。
  - adapter から Host への通知（callback / event）の型は無い。終端は `callTool` の戻り値で返る。相手の前提（`requestId` と outcome だけの通知）とは合わない。通知が要るなら未実装で、形を知らせてもらい sam へ上げる、と伝えた。
  - 「Host には渡すが iframe へは出さない」値の経路は無い。`_meta['kuroco/auth/view']` は iframe に見せる値で、分けている相手は model と ledger。
- 残作業へ追加: bantou #183 側が Host への通知、または iframe へ出さない Host 限定の経路を必要とするかの確認（相手の返信待ち）。必要となった場合は未実装で、sam の判断が要る。
- この追記の commit の後に検査は再実行していない（変更はこの文書だけ）。

## 2026-12-28 22:40 JST 追記: candidate（検証版）の準備と他担当への回答（#24）

対象: branch `feat/24-auth-runtime`（worktree `.git/kuroco-logs/auth24-wt`）、PR #28（未 merge・レビュー未受領）。これより上の記述は、この追記より前の状態。

### 実施内容
- CodeGraph #34 担当（agent-messenger の `p33xs64h`）の依頼で、PR #28 の `@kuroco/contract` / `@kuroco/runtime`（`./mcp-app` を含む）の候補アーカイブをローカルに作った。**remote へは push していない**。
- local branch `candidates/cac9c54`（worktree `.git/kuroco-logs/cand-cac9c54-wt`）の head は `04cbd26`、親は source の `cac9c547bb8d38b18258c8d19e75fcf931accff6`。中身は `candidates/<source の SHA>/` の `SOURCE`・`SHA256SUMS`・tgz 2 つ。
- sha256: contract=`c41f42d376988e5899ae64d3f4bb1981018c369659ff561a3f293e0a58281226`、runtime=`ffc275162654af9a54dd5ad8dcf99b7a55c18a704a6946313b2f69677eea91c9`。tgz の元は `.git/kuroco-logs/cand-out/`。
- bantou #183 担当（`JAI280-TUI`）へ、adapter の型の原文と `callTool` / `close` の挙動を回答した。

### 確認できた事実
- `0282a1c` と `cac9c54` の差は `docs/handoff.md` だけで、`packages` と root の `package.json` / `package-lock.json` に差は無い。
- tgz 2 つを別ディレクトリへ install し、`@kuroco/runtime/mcp-app` の import と `createAuthMcpApp({agents:{}})` の status 呼び出しが通った。
- `SHA256SUMS` の照合は OK、worktree 内の tgz は `cand-out` と一致。

### 途中の誤りと復旧
- 最初の `git worktree add` が「path が既に存在する」で失敗し、既存の worktree `cand-wt`（`candidates/ddcb200`）の中で commit した（`bab122a`、親 `486a714`）。remote へは出ていない。
- local の `candidates/ddcb200` を `486a714`（remote と同じ）へ戻し、新しい worktree で `bab122a` を cherry-pick して `04cbd26` を作った。`bab122a` は reflog にだけ残る。

### 未実施・未検証
- candidate の push。sam へ、配置してよいかと source の SHA を確認中で、返答が無い。依頼元の言う「sam-http の了承（13:22Z）」はこちらへ届いていない。
- `cac9c54` を checkout しての pack の作り直しと digest の照合。
- adapter の `close` 経由で、待っていた呼び出しが `auth_cancelled` で返る事の試験。
- 実 Host・実 OAuth・実 CLI・Windows は、これまでと同じく未実測。

### 次に再開する手順
1. agent-messenger の `check_messages` で sam / sam-http の返答を読む。
2. 配置の了承があれば `git -C .git/kuroco-logs/cand-cac9c54-wt push origin candidates/cac9c54` を実行し、`git ls-remote origin refs/heads/candidates/cac9c54` が `04cbd26` を指す事を確かめ、head の SHA と digest を `p33xs64h` と sam へ知らせる。
3. source の SHA が変わる場合は、その commit で pack を作り直し、`candidates/<新しい SHA>/` で同じ形の commit を作る（版数は `0.1.0-rc.2` のままなので digest で区別する）。
4. 了承されなければ、worktree `cand-cac9c54-wt` と local branch `candidates/cac9c54` を削除する。

## 2026-12-28 22:32 JST 追記: adapter の close の試験を追加（#24）

対象: branch `feat/24-auth-runtime`（worktree `.git/kuroco-logs/auth24-wt`）、PR #28（未 merge・レビュー未受領）。これより上の記述は、この追記より前の状態。

### 実施内容
- `packages/runtime/test/auth.ts` の「mcp app: 取消と close …」の試験に、承認待ちの `respond` がある間に `close` する検査を足した。待っていた呼び出しは state `failed`・code `auth_cancelled` で返る。`close` を 2 回呼べる事も見ている。
- 変更は試験ファイルとこの文書だけ。`packages/*/src` は変えていない。

### 検証（この commit の前の作業ツリーで実行）
- `npm run typecheck`: exit 0
- `npm run test:node` / `npm run test:bun`: exit 0（auth 13/13）
- `npm run acceptance` / `npm run acceptance:mutation`: exit 0

### 前の追記からの変更点
- 前の追記の「未実施・未検証」のうち、「adapter の `close` 経由で、待っていた呼び出しが `auth_cancelled` で返る事の試験」は、この追記で実施済みになった。他の項目は変わっていない。
- candidate（local branch `candidates/cac9c54`、head `04cbd26`）は source `cac9c54` のままで、この commit を含まない。remote へは push していない。sam の返答は無い。

### 次に再開する手順
- 前の追記の「次に再開する手順」と同じ。
