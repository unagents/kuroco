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

## 2026-12-28 22:36 JST 追記: 接合用の隔離候補 candidates/cac9c54 を push（#24）

対象: branch `feat/24-auth-runtime`（worktree `.git/kuroco-logs/auth24-wt`）、PR #28（未 merge・レビュー未受領）、candidate branch `candidates/cac9c54`（worktree `.git/kuroco-logs/cand-cac9c54-wt`）。これより上の記述は、この追記より前の状態。上の追記にある「candidate は remote へ push していない」「sam の返答は無い」は古い状態。

### 経緯
- sam-http から 2026-12-28T13:33Z に、CodeGraph / Bantou 接合用の隔離候補 branch への通常 push の許可を受けた。条件は、正式配布と main / develop への merge はしない、同じ source の完全な SHA で再 pack して digest と SOURCE を照合する、Actions を動かさない、実 secret を使わない。

### 実施内容
- source `cac9c547bb8d38b18258c8d19e75fcf931accff6` を新しい worktree `.git/kuroco-logs/cand-repack-wt`（detached）に checkout し、`npm ci` → `npm run build` → `npm pack -w @kuroco/contract -w @kuroco/runtime` で tgz を作り直した（出力先 `.git/kuroco-logs/cand-repack-out`）。
- 作り直した tgz を、候補 commit `04cbd26b7063b50c53bbcd9f53b6703c0346c370` の tgz と照合した。2 つとも byte 一致（`cmp` と `shasum -c`）。`SOURCE` も一致。
- `candidates/cac9c54` を通常 push した（force なし）。remote の head は `04cbd26b7063b50c53bbcd9f53b6703c0346c370`、親は source の SHA。候補 commit の中身は `candidates/<source の SHA>/` の `SOURCE`・`SHA256SUMS`・tgz 2 つだけ。
- 固定候補の情報（branch head、原本 SHA、pack の SHA-256、注意点）を CodeGraph #34 担当（`p33xs64h`）と Host 担当 JAI280-TUI（`21wegmiu`）へ agent-messenger で送った。送信は成功。受領の返信は未確認。

### pack の SHA-256
- `c41f42d376988e5899ae64d3f4bb1981018c369659ff561a3f293e0a58281226`  kuroco-contract-0.1.0-rc.2.tgz（61104 bytes）
- `ffc275162654af9a54dd5ad8dcf99b7a55c18a704a6946313b2f69677eea91c9`  kuroco-runtime-0.1.0-rc.2.tgz（56661 bytes）

### 確認できた事実
- push 後に remote 上の `SOURCE` と `SHA256SUMS` を GitHub API で読み、上の値と一致した。
- workflow `linux-acceptance` の起動条件は `main` と `feat/v1-linux-acceptance` への push と `workflow_dispatch` だけ。push の前後で Actions の実行数は 12 のまま、`candidates/*` を head とする実行は 0 件。
- tgz を展開して調べた結果、`.env*`・`*.pem`・`*.key` は 0 件、token 形式の pattern の検出は 0 件、`/Users/`・`/home/` を含む file は 0 件。
- push の後、`main`（`cc5e1b7`）・`develop`（`7fccc6f`）・`feat/24-auth-runtime`（`abce17a`）は変わっていない。

### 未実施・未検証
- 候補は PR #28 の head より前の commit から作っている。source と `abce17a` の差は `packages/runtime/test/auth.ts` と `docs/handoff.md` だけで、`packages/*/src` に差は無い。CLI spawn 型以降の試験追加のうち `cac9c54` より後の分は候補に入っていない。
- 再 pack した tgz での install と import の試験はしていない（byte 一致した元の tgz では、前の追記のとおり別ディレクトリへの install と import を確認済み）。
- 実 Host（Bantou / CodeGraph）、実 OAuth、実 CLI、Windows では実測していない。共通 MCP App の HTML は画面として動かしていない。
- npm への publish はしていない（両 package とも `private: true`）。main / develop への merge はしていない。

### 残作業・阻害要因
- sam の判断待ち: 保護 store の暗号化の要否、試行の期限を設定する公開の口、#27 → #28 の merge 順とレビュー担当。
- 作業用の worktree `cand-repack-wt` と出力 `cand-repack-out`、`cand-out`、`cand-smoke` は残してある（`.git/kuroco-logs` の下で、git 管理外）。不要になったら `git worktree remove` で片付ける。

### 次に再開する手順
1. agent-messenger の `check_messages` で sam / sam-http / `p33xs64h` / `21wegmiu` の返信を読む。
2. PR #27 / #28 のレビューを `gh pr view 27` / `gh pr view 28` で確認し、指摘があれば `feat/23-auth-contract` / `feat/24-auth-runtime` で対応する。
3. `packages/*/src` を変えた場合、候補は作り直しになる。新しい source の完全な SHA で `candidates/<短い SHA>` を別 branch として作り、既存の `candidates/cac9c54` は書き換えない。push の前に sam の許可を取る。
4. 候補を取り下げる指示が来た場合は `git push origin --delete candidates/cac9c54`。

## 2026-12-28 23:05 JST 追記: 軽量モデルの子 3 本と独立レビュー 2 本の結果を照合（#23 / #24）

対象: branch `feat/24-auth-runtime`（worktree `.git/kuroco-logs/auth24-wt`、HEAD `f579a8c`）、PR #27（head `c95433a`）、PR #28、候補 `candidates/cac9c54`（head `04cbd26`）。この追記は作業ツリーへの書き込みだけで、commit / push はしていない。

### 経緯
- sam-http の指示（22:53 受信）: 子 1〜3 を、親と履歴を共有しない軽量モデルの独立セッションで並行し、親は統合と判断を担当する。外部 session・新 scope・Actions・実秘密・正式配布は禁止。

### 実施内容（子ごとのモデルと清浄セッションの証拠）
各子は最初に `read_history` を引数なしで呼び、返った値を報告した。値は子の報告のまま。
- 子1 candidate の source / digest 照合: `gemini-3.5-flash-lite`。start_turn=1 / end_turn=464 / matched_turns=1 / total_chars=2778。
- 子2 adapter の state / interaction 契約と Host 最小境界: `gemini-3.8-flash`。1 / 472 / 1 / 2274。読み取りだけ。
- 子3 CLI fixture と秘密非露出: `gemini-3.8-flash`。1 / 470 / 1 / 3681。書き込みは `.git/kuroco-logs/cand-repack-smoke/child3/verify.mjs` だけ。
- PR #28 独立レビュー（出し直し）: `gemini-3.8-flash`。1 / 487 / 1 / 2357。読み取りだけ。
- PR #27 独立レビュー（出し直し）: `gemini-3.8-flash`。1 / 1 / 0 / 0。読み取りだけ。
- モデル指定なしで出した最初の PR #27 / #28 レビュー 2 本は、道具の呼び出しだけで終わり本文が無かったため、上の 2 本で出し直した。

### 確認できた事実
子1（remote から取り直した照合。8 項目すべて一致と報告）
- `candidates/cac9c54` の head は `04cbd26b7063b50c53bbcd9f53b6703c0346c370`、親は `cac9c547bb8d38b18258c8d19e75fcf931accff6` の 1 つ、追加は SOURCE / SHA256SUMS / tgz 2 つの 4 file。
- SHA-256 と大きさ: contract `c41f42d3…`（61104 bytes）、runtime `ffc27516…`（56661 bytes）。ローカルで作り直した tgz と `cmp` で一致。
- `cac9c54` から `f579a8c` までの差分は `docs/handoff.md` と `packages/runtime/test/auth.ts` だけ（ahead 5、behind 0）。`candidates/` を head とする Actions の実行は 0 件。

子3（候補 tgz から install した package を node で実行。終了コード 0）
- status / start / respond / 失敗 / cancel / 契約に合わない respond / 未知の agent の各経路で、合成の印（`MARK-…`）は `content` と `structuredContent` に出なかった。`authAppModelResult` と `authAppLedgerArguments` の出力にも残らなかった。
- `_meta` には、認可 URL・device code・status の detail の印が載った（設計どおり）。
- 親が原文で確認: `normalize` は、Plugin が素の `Error` を投げた時は固定文面の `auth_failed` に丸め、認証の失敗コードを持つ `KurocoError` の時だけ文面（500 字まで）を引き継いで `_meta` に載せる。
- CLI spawn 型の fixture（読み取り）: `node:child_process` の `spawn` で子 process を起動し、TS 型と同じ `authenticate` を通り、`process.kill(pid, 0)` で pid の生死を見ている。

子2 と レビュー 2 本の指摘のうち、親が原文で確認したもの
1. `docs/auth-contract.md` に、HTML が使う Host 側の `ui/initialize`・`ui/open-link`・`ui/notifications/initialized`・`ui/notifications/tool-result` の記述が無い（`mcp-app-html.ts` 55・140・153・162・163 行目。子2 が書いた行番号は誤り）。子2 の重大度は「高」。
2. 文書 179 行目は state に `pending` を挙げるが、`start` / `respond` は `settle` で、`cancel` は終端まで待つため、grep で見た範囲では `pending` を返す経路は見当たらない。
3. `mcp-app-html.ts` 37 行目は `window.parent.postMessage(msg, '*')`。受信側は 46 行目で `ev.source !== window.parent` を見るだけで、origin は見ていない。文書に origin / sandbox / iframe の記述は無い。影響（不正な親 frame への漏れ）は推測で、未確認。
4. `packages/contract/src/asset.ts` 102 行目の `export_conflict` は model の `x.key` だけを `auth` と比べ、`x.value` を見ていない（PR #27 側）。実際に export 名が衝突するかは未確認。
5. `validateAuthInteractionRequest` / `validateAuthInteractionResponse` は `index.ts` から export されていない（PR #27 側。意図した範囲かは未確認）。

指摘のうち、親の確認で問題としなかったもの
- `storeFile` に agent 名の検査が無い: `authHandle` の呼び出し元は `sdk.ts` 347 行目だけで、registry の読み込み時（141 行目）に `PLUGIN_ID_PATTERN` で検査している。防御的な検査の追加は任意。
- `close()` を怠ると次回まで `auth_attempt_conflict` が残る: 試行の占有は `finally` で解放される（`auth.ts` 233-239 行目）。子2 の記述は推測で、原文では裏付けていない。
- `AuthStatus` の `method` が任意: 型のコメント（54-59 行目）と `validateAuthStatus` は一致している。必須にするかは契約の判断。

### 変更ファイル
- `docs/handoff.md`（この追記。未 commit）。
- git 管理外: `.git/kuroco-logs/child1-digest/`（子1 が取得した 4 file）、`.git/kuroco-logs/cand-repack-smoke/child3/verify.mjs`（子3）。
- `packages/*/src`、PR #27 / #28、候補 branch は変えていない。

### 未実施・未検証
- 上の 1〜5 の修正はしていない。レビューの指摘を PR へ comment していない。
- 取消の試験は `setTimeout` 20ms と `sleep` 200ms / 250ms に依存している（子3 が「弱い」と指摘）。負荷を掛けた繰り返し実行はしていない。
- 実 Host（Bantou / CodeGraph）、実 OAuth、実 CLI、Windows では実測していない。HTML は画面として動かしていない。
- 子の報告は親が全項目を再実行したわけではない。親が原文で確かめたのは上に「親が原文で確認」と書いた項目だけ。

### 残作業・阻害要因
- sam の判断待ち: 1〜5 をどの PR で直すか（1・2・3 は文書と `mcp-app-html.ts` で #28、4・5 は #27）。3 の targetOrigin の決め方は Host との取り決めが要る。
- 前の追記の判断待ち（保護 store の暗号化、試行の期限の公開の口、#27 → #28 の merge 順）は変わらず残っている。

### 次に再開する手順
1. agent-messenger の `check_messages` で sam / sam-http の返信を読む。
2. 直す指示が来たら、4・5 は `feat/23-auth-contract`、1・2・3 は `feat/24-auth-runtime` で対応し、対象の試験と build を実行する。
3. `packages/*/src` を変えた場合は、前の追記の手順 3 のとおり候補を別 branch で作り直す（`candidates/cac9c54` は書き換えない。push の前に sam の許可を取る）。
4. この追記を commit / push するかは sam の指示に従う（push すると PR #28 の head が変わる）。
5. 2026-12-28 23:05 JST: 上の照合結果と判断待ち A〜D（1〜5 を直すか・3 の targetOrigin・この追記の commit / push・前回からの判断待ち）を agent-messenger で sam へ pull 送信済み。返信は未受信。

## 2026-12-28 23:20 JST 追記: sam-http の指示 A〜D への対応（#28 の文書整合、Host 境界の否定 fixture、#27 の 4・5 の判定）

対象: branch `feat/24-auth-runtime`（worktree `.git/kuroco-logs/auth24-wt`、追記前の HEAD `f579a8c`）、PR #27（head `c95433a`、変更なし）、PR #28、候補 `candidates/cac9c54`（head `04cbd26`、変更なし）。直前の 23:05 の追記は当時の状態で、1〜5 の扱いはこの追記が最新。

### 経緯
- sam-http の指示（23:06 JST 受信）: A-(1) Host の method / 通知を `auth-contract.md` へ記載、A-(2) `pending` は文書の説明を整合（黙って削除しない）を先行 GO。A-(3) iframe 境界は Host #183 担当（JAI280-TUI、21wegmiu）と照合し、合成対照で実証して最小修正案を先に報告。#27 の (4) は反例を確認して実在する欠陥だけ直す、(5) は根拠が無ければ非公開のまま。C: handoff の docs-only commit / push は許可。D: 暗号化と期限の新しい公開の口は拡大しない。統合順は #27 → #28。

### 実施内容
- `docs/auth-contract.md` に 20 行を追記（削除なし）。(a) `state` 4 種の意味と、今の adapter では `kuroco_auth_start` / `respond` / `cancel` の結果に `pending` が現れない事、画面に `pending` 専用の表示が無い事。(b)「画面が Host へ求める method と通知」の節（`ui/initialize`、`ui/notifications/initialized`、`tools/call`、`ui/open-link`、`ui/notifications/tool-result` の向き・params・画面が読む結果・error の時の画面）。
- 子（親と履歴を共有しない軽量モデル）: 子1 docs / state 契約の照合、子2 Host 境界、子3 #27 の 4・5（`gemini-3.8-flash`）。子2 の最初の報告は「`child-host/harness.mjs` を実行した」としたが file が存在せず、未検証として捨て、`gemini-3.8-flash` で出し直した（run 3186）。
- Host #183 担当から 6 点の回答を受領（bantou の `feature/183-mcp-apps-host`、origin `f5066763`。担当の申告では source を読んだだけで実測なし。親は bantou 側の原文を確かめていない）。

### 確認できた事実
(3) Host 境界（親が再実行して一致。`.git/kuroco-logs/cand-repack-smoke/child-host/harness.mjs`、362 行、SHA-256 `2bbed6d1…c9b9c0`、終了コード 0。HTML は候補 tgz から install した package の `readResource('ui://kuroco/auth')`）
- 陽性対照: `ui/initialize` の応答の後、`ui/notifications/initialized` と `tools/call`（`kuroco_auth_status`）を送る。
- source が親でない応答、送っていない id（99999）の応答、壊れた通知 3 種（jsonrpc 無し / 未知の method / params が文字列）は、例外なし・追加の送信 0 件。
- 観測: 対話の途中に、別の内容の `ui/notifications/tool-result`（`agents` 付き）を親から入れると、対話の画面が一覧で上書きされる。`mcp-app-html.ts` 55 行目に対話中かどうかの条件が無い事と合う。
- 観測: `openLink` の URL の印は `ui/open-link` の `params.url` にだけ入り、他の message には入らなかった。
- `ui/open-link` へ渡る URL は契約側で検査済み: `isOpenableUrl`（`contract/src/auth.ts` 193-200 行目）は userinfo なしの `https:` か loopback の `http:` だけを通し、runtime は Host へ渡す前に `validateAuthInteractionRequest` を通す（`runtime/src/auth.ts` 193 行目）。
- harness は node:vm と自作の最小 DOM。`ev.source` は同じ runtime 内の object の一致で比べており、`ev.origin`、iframe の sandbox、CSP は再現していない。

Host 担当の回答（未実測・親は未確認）
- 二重 iframe で、View の `window.parent` は Host ではなく sandbox proxy。proxy は `ev.source` で照合し、proxy → View の targetOrigin は `'*'`。
- 内側 iframe の sandbox の既定値に `allow-same-origin` が有り、source 上は origin は opaque でない読み。Host が `params.sandbox` に渡す実値と実 origin は未確認。
- open-link は Host 側でも http / https・userinfo なし・2048 文字以下を検査し、毎回利用者に確認する。
- Host は `_meta` を削らず View へ渡す。この Host は会話を持たない。Center 側と ledger の扱いは未確認。

(4) `export_conflict` は欠陥ではない（親が `child27/conflict.mjs` 55 行を再実行、終了コード 0）
- key `main` / value `auth` で `auth` を宣言した manifest は検査を通る。export は `m.key` だけで選ばれ（`sdk.ts` 381-382 行目）、`value` は export 名に使われない（`packages/contract/README.md` 63 行目）ので、衝突しない。修正しない。

(5) `validateAuthInteractionRequest` / `Response` は非公開のままにする
- `index.ts` 1-2 行目は「ここに列挙した物だけが公開 I/F」とし、c95433a の `index.ts` に該当は 0 件。runtime は `@kuroco/contract/dist/src/internal.js` から import している。公開を求める caller は見つかっていない。
- 子3 が根拠に挙げた「`auth-contract.md` 38 行目の公開する validate 関数の記述」と「`internal.ts` 18 行目」は、親の grep では確認できなかった（結論の根拠には使っていない）。

### (3) の最小修正案（未実装。sam の判断待ち）
- targetOrigin の `'*'` は今は変えない。絞れるかは内側 iframe の実 origin 次第で、Host 側の `params.sandbox` の実値と実 origin の実測が要る。
- 受信の `ev.source === window.parent` は、Host 担当の所見では Host の作り（proxy が親）と合う。
- 直す候補は 1 点: 対話の応答待ちの間は `ui/notifications/tool-result` による一覧の描き直しをしない（`mcp-app-html.ts` 55 行目に条件を足す）。`packages/runtime/src` の変更になるので、採る場合は候補の作り直しと CG / Host への通知が要る。

### 変更ファイル
- `docs/auth-contract.md`（+20 行）、`docs/handoff.md`（23:05 の追記とこの追記）。この 2 file を docs-only で commit する。push の結果は次の追記か sam-http への報告に書く。
- git 管理外: `.git/kuroco-logs/cand-repack-smoke/child-host/harness.mjs`（子2）、`child27/conflict.mjs`（子3）。
- `packages/*/src`、PR #27、候補 branch は変えていない。

### 未実施・未検証
- 試験と build は実行していない（変更は文書だけ）。
- MCP Apps の公式仕様に照らした「opaque sandbox なら origin は null で targetOrigin は `'*'` が必然か」の確認は、親が原文で照合できていない。
- 実 browser・実 Host（二重 iframe、実 origin）での実測は無い。他 session の拒否は、画面側に session の相関 id が無く、実証できていない（Host 側は app session ごとの closure で分ける、という担当の申告だけ）。
- 子1 の報告の全項目を親が再確認したわけではない。

### 残作業・阻害要因
- sam の判断待ち: (3) の最小修正案を採るか。Host 側の `params.sandbox` と実 origin の実測を誰が行うか。
- D（保護 store の暗号化、試行の期限の公開の口）は新仕様として拡大しない。現状は、保護 store が権限 0600 の file、期限は試行ごとの `expiresAt`、という実装の記録に留める。

### 次に再開する手順
1. `check_messages` で sam / sam-http / JAI280-TUI の返信を読む。
2. (3) の修正を採る指示が来たら、`feat/24-auth-runtime` で `mcp-app-html.ts` を直し、`harness.mjs` の 5 番目のケースが上書きされない事と、runtime の試験・build を確かめる。その後、候補を別 branch で作り直し（`candidates/cac9c54` は書き換えない）、CG / Host へ通知する。
3. 統合は #27 → #28 の順。develop / main / 正式配布の判断は別。

## 2026-12-28 23:21 JST 追記: docs-only の push と sam-http への終了時報告（#24）

この追記は作業ツリーだけに有り、commit / push していない（sam-http へ伝えた PR #28 の head を変えないため）。次に docs を commit する時に一緒に入れる。

- 実施: 23:20 の追記と `docs/auth-contract.md` の +20 行を commit `4bd2d42` にし、`feat/24-auth-runtime` へ push した（`f579a8c..4bd2d42`、fast-forward）。
- push 後に確認した事実: remote の `feat/24-auth-runtime` と PR #28 の head は `4bd2d428014a508aef02a22ea3e48e82cf6f2067`。`candidates/cac9c54` は `04cbd26`、PR #27 の head は `c95433a` のまま。Actions の実行数は push の前後で同じ（candidates 0 件、feat/24 0 件、全体 12 件）。
- sam-http へ終了時報告を agent-messenger の pull で送信済み。判断を求めた事は 3 点: (3) の `mcp-app-html.ts` 55 行目の修正を採るか、Host 側の `params.sandbox` の実値と実 origin の実測を誰が行うか、MCP Apps 公式仕様の照合を親が続けるか。返信は未受信。
- 未実施・未検証と残作業は 23:20 の追記から変わらない。
- 再開の手順: `check_messages` で返信を読み、23:20 の追記の「次に再開する手順」に従う。

## 2026-12-28 23:35 JST 追記: 55 行目の最小修正を push し、新候補 candidates/cb73475 を供給（#24）

対象: branch `feat/24-auth-runtime`（worktree `.git/kuroco-logs/auth24-wt`）、PR #28、候補 branch `candidates/cb73475`（worktree `.git/kuroco-logs/cand-cb73475-wt`）。この追記は作業ツリーへの書き込みだけで、commit / push はしていない（commit すると PR #28 の head が候補の source とずれる）。

### 経緯
- sam-http の指示（2026-12-28T14:22Z 受信）: 対話中の agents 通知による画面の上書きは最小修正 GO。対照試験の後、同じ source SHA で新候補を別 branch に作り直し、digest を CG / Host へ通知する。`04cbd26` は変えない。`'*'` は根拠なしに変えない。#27 の追加変更は不要。

### 実施内容と確認できた事実
- commit `cb73475a446e13e1ae7afc47e1cff3c29f38d1c9`: `packages/runtime/src/mcp-app-html.ts`（`busy` の追加、+7 / -3）と `docs/handoff.md` の 23:21 の追記。`feat/24-auth-runtime` へ通常 push（`4bd2d42..cb73475`）。remote と PR #28 の head が `cb73475` である事を読み取りで確認した。
- 試験（log で確認）: runtime 13/13（node、bun）、contract 75/75。
- 対照試験（repo 外の合成 fixture。node:vm と最小 DOM。親が再実行）: 修正前の package は対話の画面が一覧の通知で置き換わり、修正後は変わらない。done 画面と cancel の応答待ちは、修正後も通知で一覧に描き直される。
- 候補の pack: `cb73475` を worktree `.git/kuroco-logs/cand-cb73475-src-wt`（detached）に checkout し、`npm ci`、`npm run build`、`npm pack`。出力は `.git/kuroco-logs/cand-cb73475-out`。
  - contract: sha256 `c41f42d376988e5899ae64d3f4bb1981018c369659ff561a3f293e0a58281226`、61104 bytes。`candidates/cac9c54` の tgz と `cmp` で一致。
  - runtime: sha256 `31f14073b440f06ca72d431949a8a0f78dd4d9981f86dc3253cab414b72cb2ab`、56931 bytes。対照試験に使った仮 pack（`fix55-pre-out`）と `cmp` で一致。
- 候補 branch `candidates/cb73475`: head `ec03859c86a6729c0c5818fca091e5c90e4c8d19`、親は `cb73475` の 1 つ、追加は `candidates/cb73475a446e13e1ae7afc47e1cff3c29f38d1c9/` の SOURCE / SHA256SUMS / tgz 2 つの 4 file。新規 branch として通常 push し、remote の SOURCE と SHA256SUMS を API で読み戻して一致を確認した。
  - 最初のローカル commit `4391d05` は git が commit message の UTF-8 の警告を出したため、push の前に `--amend -F` で書き直した（`4391d05` は push していない）。
- `candidates/cac9c54` は `04cbd26` のまま。Actions の実行数は push の前後とも 12、`candidates/` を head とする実行は 0 件。
- 旧候補の source（`cac9c54`）から `cb73475` までの `packages/` の差は、`packages/runtime/src/mcp-app-html.ts` と `packages/runtime/test/auth.ts` の 2 file。

### 変更ファイル
- push 済み: `packages/runtime/src/mcp-app-html.ts`、`docs/handoff.md`（23:21 の追記まで）。
- 未 commit: `docs/handoff.md`（この追記）。
- git 管理外: `.git/kuroco-logs/cand-cb73475-*`（worktree 2 つ、出力、log、commit message の原稿）。

### 未実施・未検証
- 実ブラウザ・実 Host（Bantou / CodeGraph）では画面の挙動を確かめていない。対照試験は合成 fixture だけ。
- `postMessage` の targetOrigin（`'*'`）と受信側の origin の検査は変えていない。sandbox の実値と実 origin は測っていない。
- 版数は旧候補と同じ `0.1.0-rc.2` のまま。同じ版数で runtime の digest が違う候補が 2 つ在る。
- `packages/runtime/test/auth.ts` に画面（HTML）の `busy` の試験は足していない。

### 残作業・阻害要因
- CG / Host への digest の通知と、sam-http への終了時報告（送信の結果は次の追記か終了報告に書く）。
- sam の判断待ち: targetOrigin の扱い（Host の実測の後）、#27 → #28 の merge 順、保護 store の暗号化、試行の期限の公開の口。

### 次に再開する手順
1. agent-messenger の `check_messages` で sam / sam-http / Host 担当の返信を読む。
2. Host 側で候補を使う時は、`candidates/cb73475` の `candidates/cb73475a446e13e1ae7afc47e1cff3c29f38d1c9/` から tgz を取り、SHA256SUMS で照合する。
3. `packages/*/src` をさらに変えた場合は、同じ手順で候補を別 branch に作り直す（既存の候補 branch は書き換えない）。
4. この追記の commit / push は、次に `feat/24-auth-runtime` を変える時にまとめるか、sam の指示に従う。

## 2026-12-28 23:36 JST 追記: 新候補の digest の通知と終了時報告を送信（#24）

対象: branch `feat/24-auth-runtime`（worktree `.git/kuroco-logs/auth24-wt`）、候補 branch `candidates/cb73475`。この追記も作業ツリーへの書き込みだけで、commit / push はしていない。直前の追記の「残作業」のうち、通知と終了時報告はこの追記で送信済みに変わった。

### 実施内容と確認できた事実
- agent-messenger で次の 3 件を送信した（いずれも broker の応答は `Message sent`、delivery は pull）。
  - Host 担当 `JAI280-TUI`（`21wegmiu`）: 新候補の branch、head、source、digest、旧候補との違い、未検証の範囲。
  - CodeGraph 担当（`p33xs64h`）: 同じ内容。宛先は、旧候補を同じ id へ送った過去の記録で確かめた。
  - `sam-http`（`p7e45uq8`）: 終了時報告（実施、変えていない事、未検証、判断待ち）。
- 送信の後の `check_messages` は 2 回とも `No new messages`。

### 未実施・未検証
- 3 件とも、相手が開封したか・受領したかは確認できていない（返信なし）。
- 直前の追記の「未実施・未検証」は変わらない（実ブラウザ・実 Host、targetOrigin、画面の `busy` の試験）。

### 残作業・阻害要因
- sam / sam-http の次の指示待ち: targetOrigin の扱い、#27 → #28 の merge 順、保護 store の暗号化、試行の期限の公開の口、`docs/handoff.md` の未 commit の追記（23:35 以降の 2 つ）を commit / push する時機。

### 次に再開する手順
1. `check_messages` で返信を読む。
2. 指示が無い間は `feat/24-auth-runtime`（`cb73475`）と候補 branch を変えない。

## 2026-12-28 23:40 JST 追記: PR #28 へ対照試験の証拠・未実証・子の結果をコメントで記録（#24）

対象: branch `feat/24-auth-runtime`（worktree `.git/kuroco-logs/auth24-wt`、HEAD `cb73475`）、PR #28。この追記も作業ツリーへの書き込みだけで、commit / push はしていない（候補の source を変えないため）。

### 経緯
- sam-http の指示（2026-12-28T14:37Z 受信）: handoff は候補の source を不用意に変えない。PR #28 のコメントへ対照の証拠・未実証・子3 の結果（公式仕様の原文照合が未報告ならその事実）を記録する。repo 外の fixture は再現用の証跡として保全する。targetOrigin の変更は保留。#27 → #28 の順の親統合の準備まで。正式な merge / 配布は別。

### 実施内容と確認できた事実
- PR #28 へコメントを 1 件投稿した: ��原稿は `.git/kuroco-logs/pr28-comment-evidence.md`）。投稿の後、PR の head は `cb73475` のまま。
- 対照試験の log 4 本（`ctl-parent-cand-repack-smoke-*`、`ctl-parent-fix55-smoke-*`）の PASS / FAIL を読み直した。`ctl-parent-before.log` など名前に package 名の無い 4 本は、起動時のエラーで終わった失敗分で証拠ではない。
- 子2（公式仕様の原文照合）は報告済み。親が `.git/kuroco-logs/child-spec/` の原文と突き合わせ、`apps.mdx`・`message-transport.ts`・`spec.types.ts`・`app.ts` の引用は一致した。
- 子2 が `csp-cors.md` から引いた 2 つの引用は原文に無かった。「targetOrigin `'*'` は必然」という子2 の結論は採っていない。原文で言えるのは「公式 SDK は `"*"` で送り `event.source` だけを検査する」まで。
- 子3 は probe の設計だけで、実装・実行はしていない。

### 変更ファイル
- 未 commit: `docs/handoff.md`（23:35 以降の追記）。
- git 管理外: `.git/kuroco-logs/pr28-comment-evidence.md`。

### 未実施・未検証
- 実ブラウザ・実 Host での挙動、sandbox の実値と実 origin の実測、probe の実装。
- 子2 の取得元 commit の SHA、params の形の一致、仕様の本文の全文は親が確かめていない。
- #27 → #28 の統合の準備（rebase や merge の試行）はしていない。

### 残作業・阻害要因
- Host 担当から sandbox / origin の実測が来たら、既存の境界（`ev.source` の検査、`'*'`）だけを確認する。
- sam の判断待ち: targetOrigin の扱い、正式な merge / 配布、handoff の追記を commit する時機。

### 次に再開する手順
1. agent-messenger の `check_messages` で sam / sam-http / Host 担当の返信を読む。
2. 証跡（`.git/kuroco-logs/` の `cand-repack-smoke`、`fix55-smoke`、`child-spec`、`ctl-parent-*.log`、`*-out`）は消さない。
3. 対照試験の再現: `EXPECT=before|after KUROCO_SMOKE_DIR=<smoke の場所> node <smoke の場所>/child-ctl/control.mjs`。

## 2026-12-28 23:41 JST 追記: Host 担当への手順照会の回答と、#27 → #28 の統合準備の検査（#24）

対象: branch `feat/24-auth-runtime`（worktree `.git/kuroco-logs/auth24-wt`、HEAD `cb73475`）、PR #27 / #28。この追記も作業ツリーへの書き込みだけで、commit / push はしていない。

### Host 担当（JAI280-TUI、`21wegmiu`）への手順照会
- 2026-12-28T14:22Z の sam-http の指示により、sandbox の実値と origin を既存の隔離された合成 fixture で測れるかを照会した（送信は成功）。
- 回答（2026-12-28T14:26:50Z 受信。bantou #183、worktree `feature/183-mcp-apps-host` の source の読み取りだけで、実 browser での実測はしていないとの申告。kuroco 側では bantou の source を確かめていない）:
  - Host は `params.sandbox` を渡していない（`packages/ui/api/mcp-app-host.ts:119`、params は html だけ）。proxy 側の既定 `"allow-scripts allow-same-origin allow-forms"` が使われる（`packages/ui/mcp-app/sandbox-proxy.html:38`）。外側 iframe は `sandbox="allow-scripts allow-same-origin"`（`McpAppPanel.vue:320`）。
  - View の実 origin と `ev.origin` は未実測。「View は proxy と同じ origin になるはず」は Host 担当の推定。
  - proxy は View からの message を `ev.source === inner.contentWindow` だけで判定し、`ev.origin` は見ない。Host からの message は `ev.origin !== hostOrigin` で落とす。proxy → View は `postMessage(d, "*")`。
  - 1 点目（Host が送る sandbox の値）は既存の試験 `packages/ui/test/mcp-app-host.test.ts:117-129` に `ready[0].params.sandbox` の読み取りを足せば測れる（`bun --cwd=packages/ui test test/mcp-app-host.test.ts`）。分かるのは Host が送る値で、iframe に実際に付いた属性ではない。
  - 2 点目（実 origin、`ev.origin`）は既存の物では測れない。実 browser が要る。Desktop では proxy が custom scheme（`mcpappsandbox://localhost/`、Windows は `http://mcpappsandbox.localhost/`）で配られるので、http の合成の結果が Desktop と同じとは限らない。Desktop の実 origin は Desktop の起動が要る（別承認）。
  - 合成の HTML はまだ不要との事。
  - 「targetOrigin の `'*'` を当面変えない判断と矛盾する事実は、source には見つかっていない」との申告。

### #27 → #28 の統合準備（読み取りだけの検査。ref も作業ツリーも変えていない）
- remote の head: develop `7fccc6f`、main `cc5e1b7`、`feat/23-auth-contract` `c95433a`（PR #27）、`feat/24-auth-runtime` `cb73475`（PR #28）。
- PR #27 / #28 はどちらも base が develop、state は OPEN、GitHub の表示は mergeable `MERGEABLE`、mergeStateStatus `CLEAN`。
- #27 と #28 はどちらも develop の先頭 `7fccc6f` を含む（develop から見て #27 は 2 commit、#28 は 12 commit 先）。#28 は #27 の head を含み、その上に 10 commit。
- 旧形式の `git merge-tree <base> <A> <B>`（git 2.36.1。`--write-tree` は使えない）の出力で、develop ← #27、develop ← #28、#27 ← #28 のどの組も、競合の印（`+<<<<<<<`）と `changed in both` は 0 件。
- 実際の merge / rebase の試行と、merge 後の tree での build / 試験はしていない。

### 未実施・未検証
- sandbox の実値（iframe に付いた属性）、View の実 origin、`ev.origin` の実測。probe の実装。
- #27 を develop へ merge した後の #28 の状態（base の付け替えが要るか、候補の source の SHA が変わるか）は試していない。

### 残作業・阻害要因
- sam の判断待ち: 正式な merge / 配布、targetOrigin の扱い、実 browser / Desktop での実測の承認、handoff の追記を commit する時機。

### 次に再開する手順
1. agent-messenger の `check_messages` で sam / sam-http / Host 担当の返信を読む。
2. Host から実測が来たら、既存の境界（`ev.source` の検査、`'*'`）だけを確認する。
3. merge の指示が来たら #27 → #28 の順。merge の方式で `cb73475` が変わる場合は、候補を別 branch に作り直す。

## 2026-12-29 02:06 JST 追記: sam-http の状態照会（17:05Z）への回答。作業は停止・待機（#24）

対象: branch `feat/24-auth-runtime`（worktree `.git/kuroco-logs/auth24-wt`、HEAD `cb73475`）、PR #27 / #28。この追記も作業ツリーへの書き込みだけで、commit / push はしていない。

### 実施内容
- sam-http の照会（2026-12-28T17:05Z 受信。PR #28 の実作業 / 停止の状態、未決事項、受領済みの指示で継続できるか、保全済みか。新規実装・配布・再開の依頼ではない）に、読み取りで状態を確かめて返信した（送信は成功）。変更したのはこの追記だけ。

### 確認できた事実（読み取り）
- PR #28: OPEN、head `cb73475`、MERGEABLE / CLEAN、コメント 1 件、review 0 件。PR #27: OPEN、head `c95433a`、MERGEABLE / CLEAN、コメント 0 件、review 0 件。
- develop `7fccc6f`、main `cc5e1b7`、`candidates/cb73475` = `ec03859`、`candidates/cac9c54` = `04cbd26`。Actions の実行数は 12。
- 受領済みの指示（14:22Z、14:37Z）への対応は終わっており、続けられる作業は無い。Host からの実測は届いていない。

### 未実施・未検証
- 前の追記（23:41 JST）から変わらない。実際の merge / rebase、merge 後の build / 試験、sandbox の実値・実 origin・`ev.origin` の実測、実ブラウザ・実 Host での画面の挙動。

### 残作業・阻害要因（sam の判断待ち）
- #27 → #28 の正式な merge と配布、targetOrigin（`'*'`）の扱い、実 browser / Desktop での実測の承認、この文書の未 commit の追記（23:35 JST 以降）を commit / push する時機、保護 store の暗号化、試行の期限の公開の口。

### 次に再開する手順
1. agent-messenger の `check_messages` で sam / sam-http / Host 担当の返信を読む。
2. 指示が無ければ何も変えない。Host から実測が来たら、既存の境界（`ev.source` の検査、`'*'`）だけを確認する。

## 2026-12-29 02:06 JST 追記: 同じ照会の board 版（bb-5yql3k）へも回答。作業は停止・待機のまま（#24）

対象と状態は直前の追記（02:06 JST）と同じ。この追記も作業ツリーへの書き込みだけで、commit / push はしていない。

- bantou-board（`l5xjc8hf`）経由で、17:05Z の直接メッセージと同じ内容の照会（instructionId `bb-5yql3k`、「board に一度だけ回答」との指定）が届いた。指定の形式（`order: reply`）で board へ回答した（送信は成功）。内容は直接メッセージへの返信と同じ。
- 直接メッセージへの返信は board の照会を読む前に送信済みだったので、同じ内容が sam-http と board の 2 か所へ届いている。
- 回答の後の `check_messages` は新着なし。repo、remote、PR は変えていない。
- 未実施・未検証、sam の判断待ち、次に再開する手順は 02:06 JST の追記から変わらない。

## 2026-12-29 04:02 JST 追記: sam-http の判断回答（bb-n4wuj6）を記録。handoff の追記を commit / push（#24）

対象: branch `feat/24-auth-runtime`（worktree `.git/kuroco-logs/auth24-wt`）、PR #27 / #28。この追記と、23:35 JST 以降の未 commit だった追記を、`docs/handoff.md` だけの commit として `cb73475` の上に置く。push の結果はこの文書には書いていない（終了報告と board への回答に書く）。次に再開する時は remote の head を読み取りで確かめる。

### sam-http の判断回答（2026-12-28T19:01Z 受信、bantou-board 経由、instructionId `bb-n4wuj6`）
- merge / 配布: #27 → #28 の順で統合できる候補を保全する。実 Host / 契約の合流が未達なので、main と正式配布は保留。
- postMessage: 信頼した origin / source で検証する。opaque origin が必須なら、既存の相関 / 送信元の検証で限定する。`'*'` の無条件の利用は不可。
- handoff: `docs/handoff.md` の本人指示範囲の追記だけ、既存 branch へ commit / push してよい。既存の作業は温存する。
- 保護 store の暗号化 / 試行の期限の公開 API の新設: 未合意なので追加しない。
- 実 browser / Desktop: Host の隔離検証候補が成立した後に、既存の範囲で判断する。実秘密 / 本番 / Actions は禁止。
- 今は別機能を実装しない。判断回答を記録してターンを終える。

### 実施内容
- 判断回答をこの文書に記録した。
- `docs/handoff.md` だけを commit する（`packages/` は変えない）。PR #28 の head は `cb73475` から進むが、候補 `candidates/cb73475`（`ec03859`、source は `cb73475`）と `candidates/cac9c54`（`04cbd26`）は変えない。

### 未実施・未検証
- `'*'` の無条件の利用をやめる変更は実装していない（今は実装しないとの指示）。`packages/runtime/src/mcp-app-html.ts` は `window.parent.postMessage(msg, '*')` と `ev.source !== window.parent` の検査のまま。
- sandbox の実値、View の実 origin、`ev.origin` の実測。実ブラウザ・実 Host での画面の挙動。
- 実際の merge / rebase の試行と、merge 後の build / 試験。

### 残作業・阻害要因
- postMessage の検証の変更（`'*'` の無条件の利用をやめる）は、着手の指示と、Host の隔離検証候補での origin の実測が前提。
- main への merge と正式配布は、実 Host / 契約の合流まで保留。

### 次に再開する手順
1. agent-messenger の `check_messages` で sam / sam-http / board / Host 担当の返信を読む。
2. `git ls-remote origin refs/heads/feat/24-auth-runtime` と PR #28 の head を読み、この追記の commit が push 済みかを確かめる。
3. 指示が無ければ何も変えない。postMessage の変更の指示が来たら、origin の実測の結果（opaque かどうか）で方式を決め、`packages/*/src` を変えた時は候補を別 branch に作り直す（既存の候補 branch は書き換えない）。

## 2026-12-29 07:54 JST 追記: postMessage の修正・版数 0.1.0・候補 candidates/5d301f5 の push（#24）

対象: branch `feat/24-auth-runtime`（worktree `.git/kuroco-logs/auth24-wt`）、候補 branch `candidates/5d301f5`（worktree `.git/kuroco-logs/cand-5d301f5-wt`）、PR #27 / #28。この追記は `docs/handoff.md` だけの commit として `5d301f5` の上に置く。この commit の push の結果はこの文書には書いていない（終了報告と sam-http への報告に書く）。直前の追記（04:02 JST）の「`'*'` の無条件の利用をやめる変更は実装していない」は古い状態で、下の通り実装済みに変わった。

### 受けた指示
- sam-http の判断（2026-12-28T22:36Z 受信、直接メッセージ）: (1) 0.1.0 を採用し、ローカルの正式候補を既存の `candidates/<source SHA>/`（tgz・`SHA256SUMS`・`SOURCE`）の形で準備する。既存の公開範囲を維持し、npm publish はしない。秘密 / SDK は同梱しない。(2) main への push で Actions が起動する前提は重大な阻害。workflow の設定変更、main への merge / push / tag、skip ci による回避は行わない。#26 は既存の代替の非 Actions 手順と必要な正規権限の読み取り確認だけ。`feat/24-auth-runtime` の postMessage の修正・必要最小の試験 / 独立 review は止めずに先行する。#27 / #28 の安全な統合候補を固定し、下流へ同じ SHA の候補を早期に共有し、正式公開に必要な残りの権限条件を明記する。
- jai-203-sam-3（Bantou #143 AUTH-B の親の担当、22:37Z 受信）: `agents[name].auth.schema / status / authenticate` の契約として #143 が固定すべき SHA と branch の照会。

### 実施内容
- `e34f959` fix(runtime): 認証画面（`packages/runtime/src/mcp-app-html.ts`）は親の origin を `location.ancestorOrigins[0]` から読み、取れた時（値が在り `'null'` でない）は `postMessage` の送り先と受信元（`ev.origin`）をその origin に限る。取れない時だけ `'*'` で送り、受信は `ev.source` が親 window である物に限る（応答はさらに `id` の相関）。公開 API・設定は増やしていない。試験 1 件（`packages/runtime/test/auth.ts` の `runView`）と `docs/auth-contract.md` の記述を追加。
- `17c2f43` test(runtime): 独立 review の minor 2 件を反映。入れ子（`['https://proxy.example', 'https://host.example']`）の時に先頭（直近の親）を使う事の試験と、`docs/auth-contract.md` 206 行の `'*'` に落ちる条件・通知の受信の記述の補足。
- `5d301f5` chore(release): `package.json`・`package-lock.json`・`packages/contract/package.json`・`packages/runtime/package.json` の版数を `0.1.0-rc.2` から `0.1.0` にした。
- 候補 `candidates/5d301f5`（commit `e456386d4da72212a778899b9b34d73c6aa7b47e`、親は `5d301f5d1edcb1e4dbdedf52ce9005da218e20c7`）: `candidates/5d301f5d1edcb1e4dbdedf52ce9005da218e20c7/` に `SOURCE`・`SHA256SUMS`・`kuroco-contract-0.1.0.tgz`・`kuroco-runtime-0.1.0.tgz`。pack は source を別の worktree（`.git/kuroco-logs/cand-5d301f5-src`）に checkout し、`npm ci` → `npm run build` → `npm pack` で作った。最初の候補 commit（`a307248`）は message が UTF-8 として不正だったので、push の前に message を file から入れ直して amend した（tree は不変）。
- push（通常 push、force なし）: `feat/24-auth-runtime` を `7ad1ba1` → `5d301f5`（fast-forward）、`candidates/5d301f5` を新規に `e456386`。
- jai-203-sam-3 へ返信（22:41Z 頃、送信は成功）: 契約の固定先は branch `feat/23-auth-contract`、SHA `c95433a3e1e52b7366859b15a72dbe4fbd66514a`（PR #27 の head）。runtime の SHA と 0.1.0 の候補の SHA は別途伝えると書いた。

### 確認できた事実
- 独立 review（履歴を共有しないサブエージェント、読み取りだけ、対象は `e34f959`）: 判定は「このまま統合してよい」、指摘は minor 2 件（上の `17c2f43` で反映）。reviewer は実ブラウザ・試験・build を実行していない。`17c2f43` と `5d301f5` は独立 review を受けていない。
- `e34f959`（darwin arm64、node v24.16.0、bun 1.3.13）: typecheck exit 0、`test:node` / `test:bun` exit 0（107/107、22/22、75/75、109/109（1 skipped）、v2 24/24、30/30、14/14）、`npm run acceptance` exit 0（PASS）。
- `17c2f43` を作る時: `@kuroco/runtime` の `test:node` / `test:bun` exit 0。
- `5d301f5`（clean な作業ツリー）: `npm run acceptance` exit 0、`artifacts/acceptance-result.json` は `ok: true`、`sourceSha` = `5d301f5…`、`workingTreeDirty: false`、node 50/50、public-node 12/12、bun-standalone 50/50、public-bun-standalone 12/12。`npm run acceptance:mutation` は `mutation result: PASS`。typecheck と `test:node` / `test:bun` は、同じ内容の commit 前の作業ツリーで exit 0。
- 候補の digest: contract sha256 = `ad0cb59a0f721d81867cff2b3eabc3ee1bdb33aafe7bfb5c51c3f0ee26c4cb56`、runtime sha256 = `359c7e54345d27e8011cb87f1ab716112c6524b6f392d848e9619b5f7701a678`。別 worktree で作り直した pack と受入が作った tgz は 2 つとも一致。push 後に remote の `origin/candidates/5d301f5` から読んだ `SOURCE`・`SHA256SUMS`・tgz の digest も一致。
- tgz の中身の検査: `.env*` / `*.pem` / `*.key`、token 形式の文字列、`/Users/` ・ `/home/` の path、`node_modules` はどれも 0 件。
- 別ディレクトリ（`.git/kuroco-logs/cand-5d301f5-smoke`）への `npm install --offline` と `@kuroco/runtime` / `@kuroco/contract` の import は exit 0。
- push の後（2026-12-28T22:53Z 頃の読み取り）: main `cc5e1b7`、develop `7fccc6f`、`feat/23-auth-contract` `c95433a` は不変。tag は無い。Actions の run 一覧の先頭 3 件は push の前後で同じ（最新は 2026-12-22 の `50967921564`）で、この push による起動は見えなかった。PR #27（head `c95433a`）と PR #28（head `5d301f5`）は OPEN、base は develop、MERGEABLE / CLEAN。
- #26 の読み取り確認: issue は OPEN、コメント 0 件。自分の token の権限は admin / maintain / push。main に branch 保護は無い（API は 404 `Branch not protected`）。workflow の起動条件は grep で `feat/v1-linux-acceptance` と `main` への push、手動実行と読めた。

### 変更ファイル
- `feat/24-auth-runtime`: `packages/runtime/src/mcp-app-html.ts`、`packages/runtime/test/auth.ts`、`docs/auth-contract.md`、`package.json`、`package-lock.json`、`packages/contract/package.json`、`packages/runtime/package.json`、`docs/handoff.md`（この追記）。
- `candidates/5d301f5`: `candidates/5d301f5d1edcb1e4dbdedf52ce9005da218e20c7/` の 4 file。
- 既存の候補 branch（`candidates/cb73475`、`candidates/cac9c54` など）は変えていない。

### 未実施・未検証
- 実 Host・実ブラウザ・実 OAuth・Windows・Linux での実測。sandbox の実値、View の実 origin、`ev.origin` と `ancestorOrigins` の実測（試験は node:vm の偽の window の上だけ）。
- 実 Host の Sandbox proxy が proxy window 自身から再 `postMessage` するかどうか、親の遷移の後の `ancestorOrigins` の挙動（reviewer の推測に留まる）。
- #27 → #28 の実際の merge / rebase と、merge 後の build / 試験。
- npm publish、tag、Release、main / develop への merge（していない）。
- #26 の実装（代替の非 Actions 経路の整備、workflow の停止）はしていない。

### 残作業・阻害要因
- 正式公開に必要な残りの条件: (a) main への push は現行の workflow で Actions を起動するので、#26（Actions の廃止）の合意と実施が先。workflow の設定変更・skip ci での回避は禁止されている。(b) #27 → #28 を develop / main へ merge する承認。merge の方式で source の SHA が変わる場合は、候補を別 branch に作り直す。(c) npm への publish の承認と、`@kuroco` scope へ publish できる npm の権限（この環境で持っているかは確かめていない）。(d) tag / Release の承認。(e) 実 Host / 契約の合流（Bantou #143）と、実ブラウザでの origin の実測。
- この追記の commit で PR #28 の head は候補の source（`5d301f5`）から文書 1 commit 分だけ進む。`packages/` は変えないので候補は作り直さない。
- 保護 store の暗号化、試行の期限の公開 API は未合意のまま（追加していない）。

### 次に再開する手順
1. agent-messenger の `check_messages` で sam / sam-http / board / jai-203-sam-3 / Host 担当の返信を読む。
2. `git ls-remote origin refs/heads/feat/24-auth-runtime refs/heads/candidates/5d301f5` と PR #28 の head を読み、この追記の commit が push 済みか、候補が `e456386` のままかを確かめる。
3. sam-http と jai-203-sam-3 へ、runtime の source SHA（`5d301f5`）と候補（`candidates/5d301f5` = `e456386`、digest 2 つ）を伝えたかを、送信の記録で確かめる。未送信なら送る。
4. 指示が無ければ何も変えない。`packages/*/src` を変えた時は、新しい source SHA で候補を別 branch に作り直す（既存の候補 branch は書き換えない）。

## 2026-12-29 08:03 JST 追記: 独立 review（17c2f43 / 5d301f5 / 0d9f47a）の結果と、Chrome での origin の隔離試験（#24）

- 対象: branch `feat/24-auth-runtime`（worktree は local の `.git/kuroco-logs/auth24-wt`）。この追記の前の head は `0d9f47a`。候補は `candidates/5d301f5`（`e456386`、source `5d301f5`）で、この追記では変えていない。
- 直前の追記との区別: 直前の追記の「`17c2f43` と `5d301f5` は独立 review を受けていない」「実ブラウザでの実測は未実施」は古い。下記が最新。

### 実施内容と確認できた事実

1. 独立 review（sam-http の 22:56Z の指示。会話の履歴を共有しない子で実行、読み取りの git だけ）
   - 対象は `17c2f43`（試験と契約文書）、`5d301f5`（版数 0.1.0）、`0d9f47a`（handoff の追記）。判定は 3 つとも「このまま統合してよい」、指摘なし。
   - review が確かめた事: `packages/runtime/test/auth.ts` の追加試験は `ancestorOrigins` の先頭を使う事を検査している（review の読みでは、末尾を使う実装に変えると落ちる。実際に変えて落とす事はしていない）。`docs/auth-contract.md` の `postMessage` の記述は実装と一致。`package-lock.json` の差分は版数 5 行だけ。`private: true` は維持。`e34f959..0d9f47a` で `packages/*/src` の変更は無い。
   - review が確かめていない事: build・試験の実行、remote、候補の digest、push と PR の状態、実ブラウザ。契約文書の「`referrerpolicy` で値が `'null'` になる」という括弧内は、code からは確認できないブラウザの挙動の記述（下の実測では、Chrome で `referrerpolicy="no-referrer"` を付けても `'null'` にならなかった）。
2. 認証画面（`ui://kuroco/auth`）の origin の隔離試験（実ブラウザ）
   - 環境: この Mac の Chrome 159.0.8154.113（headless、一時 profile）、Node v24.16.0。Host と proxy は `http://127.0.0.1` の別 port（別 origin）。画面は候補 `candidates/5d301f5` の tgz から install した `@kuroco/runtime` 0.1.0 の `AUTH_APP_HTML` をそのまま使用。
   - 実測 1（proxy は bantou #183 の担当の回答を写した自作。画面と同じ載せ方の probe で内側の値を読んだ）。6 通りとも、画面は `ui/initialize` → `ui/notifications/initialized` → `tools/call kuroco_auth_status` まで送った。
     - 実形（外側 `sandbox="allow-scripts allow-same-origin"` + `referrerpolicy="no-referrer"`、内側 `allow-scripts allow-same-origin allow-forms`、`document.write`）: probe の `location.ancestorOrigins` は `[proxy, host]`、proxy から受けた `ev.origin` は proxy の origin。画面は一覧（登録なしの文面）を描いた。
     - `srcdoc`、内側が opaque（`allow-same-origin` 無し）、内側に `referrerpolicy="no-referrer"`、外側の `referrerpolicy` 無し: いずれも `ancestorOrigins` は `[proxy, host]`、`ev.origin` は proxy の origin。
     - 外側から `allow-same-origin` を外す（proxy が opaque）: `ancestorOrigins` は `["null", host]`、`ev.origin` は `null`。この場合は `contentDocument` が取れず `srcdoc` に落ちた。実装上、画面は `'*'` で送る側になる。
   - 実測 2（proxy の script は bantou #183 の `packages/ui/mcp-app/sandbox-proxy.html` 17-79 行の原文。担当（21wegmiu）の 2026-12-28T22:59Z の返信の貼付をそのまま使用。配信は `/` だけで、CSP header は付けていない）。3 通りとも、Host に `ui/notifications/sandbox-proxy-ready` → `ui/initialize` → `ui/notifications/initialized` → `tools/call kuroco_auth_status` が届いた。
     - 実物の属性: Host が proxy から受けた `ev.origin` は proxy の origin。
     - 外側から `allow-same-origin` を外す: `ev.origin` は `null`。
     - `params.sandbox="allow-scripts allow-forms"`（内側が opaque）: `ev.origin` は proxy の origin。
   - この実測の限界:
     - 画面の送り先（targetOrigin）は、画面自身の値を直接読んでいない。probe の値と実装（`ancestorOrigins[0]`）からの導出。
     - 実測 2 では内側の `ancestorOrigins` を読んでいない（実測 1 だけ）。
     - origin の違う message を捨てる側は、実ブラウザでは測っていない（`node:vm` の試験だけ）。
   - sam-http の判断（22:59Z）: Chrome の隔離実測を採用。Safari の可視 window を開く必要はない。実 Host の WKWebView / Tauri の origin は、Host 担当の既存の隔離試験から実測できる範囲だけ連携する（他アプリの操作と、広範なブラウザ調査は不要）。独立 review の完了と、配布・受入の前提の準備を優先する。
3. Host 担当（21wegmiu、bantou #183）から得た fixture の情報（source の読み取り。実行時の値は未計測との事）
   - proxy の origin の scheme は `mcpappsandbox`（Rust 側の test は `mcpappsandbox://localhost/`）。外側 iframe は `sandbox="allow-scripts allow-same-origin"`、`referrerpolicy="no-referrer"`、`allow` 属性なし。
   - proxy は Host からの message を `postMessage(d, "*")` で内側へ中継する。画面が見るのは `ev.origin` なので、実測 2 ではこの中継のまま受かった。

### 変更ファイル

- この追記（`docs/handoff.md`）だけ。契約・公開 I/F・`packages/*/src` の変更は無い。
- 試験の script と結果は local だけ（repo には無い）: `.git/kuroco-logs/origin-probe/probe.mjs`、`probe2.mjs`、`result.json`、`result2.json`。

### 未実施・未検証

- 実機の origin（`mcpappsandbox://`）での `ancestorOrigins[0]` と `ev.origin` の実値、両者が一致するか。食い違うと、画面は正当な message を捨てて初期化が止まる。
- WKWebView / Safari、Firefox、Windows、bantou の CSP header の下での動作、実 OAuth。
- origin の違う message を捨てる側の実ブラウザでの確認。
- main / develop への merge、workflow の設定変更、tag、Release、npm publish はしていない（main と workflow の設定変更は sam-http の承認待ちで、実行禁止）。

### 残作業・阻害要因

- Host 担当へ、既存の隔離試験で読める範囲の実機の値（proxy 内または View 内の `location.ancestorOrigins`、View が proxy から受ける `ev.origin`）を照会し、23:02Z に返信を受けた。Host 側の既存の記録と source（`.scratch/mca-183/accept`、`wt-parent/packages`、handoff.md、`accept/evidence.md`）にはその 2 値を実機で読んだ箇所が無く、`mcpappsandbox://` の実 origin の文字列と、`ancestorOrigins[0]` と `ev.origin` が実機で一致するかは Host 側でも未計測。Host 側の隔離 app は稼働中だが、SB の fixture が未受領で実 Host の結合は未実施との事。新しい試験の追加は指示が無いので行われていない。実機で値が取れた時点で共有を受ける約束。
- #27 → #28 の統合と正式公開は、sam-http の判断待ち。

### 次に再開する手順

1. agent-messenger の `check_messages` で、Host 担当（21wegmiu）と sam-http の返信を読む。
2. 実機の `ancestorOrigins[0]` と `ev.origin` が届いたら、一致するかを確かめる。食い違う時は、`packages/runtime/src/mcp-app-html.ts` の 42-54 行（`parentOrigin` の決め方と受信の検査）の扱いを sam-http に照会する（独断で契約を変えない）。
3. 隔離試験をやり直す時は `cd .git/kuroco-logs/origin-probe && node probe.mjs && node probe2.mjs`（local の `cand-5d301f5-smoke` に install 済みの runtime を使う。無ければ候補の tgz から install し直す）。
4. 統合・公開の指示が出たら、remote の `feat/24-auth-runtime` と `candidates/5d301f5` の SHA、候補の `SHA256SUMS` を照合してから進める。

## 2026-12-29 08:35 JST 追記（最新）: 独立 review の出し直しの結果と、auth-contract 201 行の修正（#24）

対象: branch `docs/24-auth-contract-busy`（develop `09bb9171f83c56467f3f363cc0bdf00e5c234b6e` から作成。worktree は `.git/kuroco-logs/fix24-doc-wt`）。

### 最新の状態（これより前の節は古い状態）

- PR #27 は 2026-12-28T23:14:30Z、PR #28 は 23:14:46Z に develop へ MERGED と読めた（#28 の merge commit は `09bb917`）。`63b7b33` は develop の祖先。issue #24 は OPEN のまま。
- 前の節の「#27 → #28 の統合は sam-http の判断待ち」は古い。develop への統合は済んでいる。main・tag・Release・npm publish は未実施のまま。

### 実施内容

- `cb73475` と `4bd2d42` の独立 review を出し直した（子。読み取りだけ。試験・build は実行していない）。
  - `cb73475`: 判定は「このまま統合してよい」。指摘なし。
  - `4bd2d42`: 判定は「修正が要る」。major 1 件。`docs/auth-contract.md` 201 行は「`agents` が有る時だけ一覧を描き直す」と書くが、`packages/runtime/src/mcp-app-html.ts` 64 行は `busy` の間は描き直さない。それ以外の追記は実装と一致するとの報告。
- 親が 201 行と 64 行の実物を読み、食い違いを確かめた。develop でも同じ行に在る。
- `docs/auth-contract.md` 201 行の「画面が読む結果」へ、開始の応答待ち・対話の画面・対話への応答や取消の応答待ちの間は描き直さない事を足した（1 行の変更）。

### 変更ファイル

- `docs/auth-contract.md`（1 行）
- `docs/handoff.md`（この節）

### 検証

- 実施: `git diff` で変更が 201 行の 1 行だけである事を確認。
- 未実施: 試験・build・受入（文書だけの変更のため実行していない）。
- 未検証のまま残る事: `busy` の挙動を検査する試験は `packages/runtime/test` に無い（reviewer の `busy|tool-result` の検索が 0 件）。応答が来ない時は `busy` が戻らない（画面側に期限が無い契約 205 行と同じ扱い）。実 Host（`mcpappsandbox://`、WKWebView）での origin は未実測。

### 残作業・阻害要因

- この枝の develop への merge は sam-http の判断待ち。PR の番号は `gh pr list --repo unagents/kuroco --head docs/24-auth-contract-busy` で読む。
- `busy` の試験を足すかは未決（code の変更になるので、指示を受けてから）。
- issue #29（版別 URL の更新）は別枝の扱い。この文書には混ぜていない。記録は issue #29 の comment（`issuecomment-8167831222`）に在る。

### 次に再開する手順

1. agent-messenger の `check_messages` で sam-http の返信を読む。
2. merge の指示が出たら、remote の `docs/24-auth-contract-busy` の SHA と develop の SHA を読み、差分が `docs/` の 2 file だけである事を確かめてから進める。
3. `busy` の試験を足す指示が出たら、`packages/runtime/test/auth.ts` の共通画面の試験（node:vm の偽の window）に、対話の途中の `ui/notifications/tool-result` で画面が替わらない事と、終端の後は替わる事の 2 件を足す。

## 2026-12-29 08:40 JST 追記（最新）: busy の隔離 fixture・PR #30 の独立差分確認・候補 09bb917 との照合（#24）

対象 branch: `docs/24-auth-contract-busy`（PR #30、base develop）。worktree: `.git/kuroco-logs/fix24-doc-wt`。この節は 08:35 JST の追記より新しい。

### 実施した事（sam-http の 2026-12-28T23:36Z の指示）
- `busy` の既存動作を、repo の外の隔離 fixture 1 本で実行して検査した。code と試験 file の変更は無い。
  - fixture: `.git/kuroco-logs/busy24-scratch/busy.mjs`（repo に入れていない）。`09bb917` の build 済み `packages/runtime/dist/src/mcp-app-html.js`（sha256 `f48d44b0…`）の `AUTH_APP_HTML` の script を、`node:vm` の偽 window / document の上で動かす。
  - 結果（node 24.16.0、log は `.git/kuroco-logs/busy24-fixture.log`）: 10 項目すべて OK。
    - 対話を始める前の通知は一覧を描く。
    - 開始の応答待ちは一覧の button が無く、開始の呼び出しは 1 回だけ。
    - 開始の応答待ち・対話の画面・対話への応答待ち・取消の応答待ちの通知では描き直さない。途中の通知で `tools/call` は増えない。
    - 完了の表示・失敗の表示（Host の error）・取消の結果の表示の後の通知は一覧を描く。
- PR #30 の commit `5212e12` の独立の差分確認（読み取りだけの子）: 判定「このまま統合してよい」、指摘なし。201 行の文言は `mcp-app-html.ts` の 64 / 77 / 107 / 129 / 130-137 / 169 行と一致、表の列数も他の行と同じとの報告。子は試験・build を実行していない。
- 候補 `candidates/09bb917…` との照合: `09bb917` と `5212e12` の `packages` の tree は同じ（`54d1724fbdc9442e21aa47d68fbef377d6973427`）。`packages`・`package.json`・`package-lock.json`・`.github`・`acceptance`・`scripts` に差分は無い。候補の `SHA256SUMS` は再計算で 2 件とも OK（contract `ad0cb59a…`、runtime `359c7e54…`）。tgz に `docs/` は入っていない。

### 未実施・未検証
- fixture は Node だけ、偽の DOM の上での実行。実 browser・実 Host（`mcpappsandbox://`、WKWebView）・Bun では実行していない。repo の試験（`packages/runtime/test`）には足していない。
- 応答が来ない時は `busy` が戻らない（契約 205 行と同じ扱い）。この経路は fixture で検査していない。
- 試験・build・受入は、この PR では実行していない（文書だけの変更）。
- この追記の時点で PR #30 は未 merge。issue #24 は OPEN。

### 次に再開する手順
1. `gh pr view 30 --repo unagents/kuroco --json state,mergeCommit` で統合の有無を読む。未 merge なら、remote の枝と develop の SHA、差分が `docs/` の 2 file だけである事を確かめてから通常の merge で統合する。
2. 統合後、`gh run list --repo unagents/kuroco --limit 2` で Actions の新しい run が無い事、main が `cc5e1b7` のままである事を読む。
3. issue #24 の終了条件 3 件を、PR #27 / #28 / #30 と `docs/handoff.md` の記録で照合し、満たす時だけ Close する。#23 は OPEN のままにする。
4. 下流（bantou 側）へ、develop の新しい SHA と候補 `09bb917` の差が `docs/` だけである事を共有する。

## 2026-12-29 08:45 JST 追記（最新）: PR #30 の develop 統合と issue #24 の Close（#24）

対象 branch: `docs/24-close-handoff`（base develop `d93eac4`）。worktree: `.git/kuroco-logs/fix24-doc-wt`。この節は 08:40 JST の追記より新しい。08:40 の追記の「PR #30 は未 merge」「issue #24 は OPEN」は古い状態。

### 実施した事
- PR #30 を通常の merge commit で develop へ統合した。develop は `d93eac42f40e920d307126f6385aefb3bfe7f73a`。
- issue #24 の終了条件 3 件を照合し、根拠の comment（https://github.com/unagents/kuroco/issues/24#issuecomment-8168120179）を付けて Close した（`CLOSED / COMPLETED`、2026-12-28T23:43:58Z）。
  - 条件 3 の確認: `09bb917` の clean な worktree（`.git/kuroco-logs/cand-09bb917-src`）で typecheck・`test:node`・`test:bun` が exit 0、末尾の集計は 14/14 passed。

### 確認できた事実（Close 直後の読み戻し）
- #23 は OPEN。#29 は OPEN。
- main は `cc5e1b7`、develop は `d93eac4`。
- Actions の最新の run は 2026-12-22T03:59:18Z の `50967921564` で、新しい run は無い。
- `packages`・`acceptance`・`package-lock.json` は `09bb917` と `d93eac4` で同一。候補 `candidates/09bb917…` の `SHA256SUMS` は再計算で 2 件とも一致（08:40 の追記を参照）。

### 変更 file
- この枝: `docs/handoff.md`（この追記だけ）。code・試験・workflow の変更は無い。

### 未実施・未検証
- 受入は `09bb917` / `d93eac4` では再実行していない。記録が在るのは `5d301f5` の PASS。
- `d93eac4` から tgz を作り直してはいない（digest の照合は `09bb917` の候補に対して行った）。
- `busy` の検査は repo の外の隔離 fixture だけ。repo の試験には足していない。実 browser・実 Host（`mcpappsandbox://`、WKWebView）・Bun では未実行。
- #24 と PR #27 / #28 / #30 の Development リンクは、Close の時点では補完を確認していない。
- #29: 版別の archive URL を直接渡す任意版への更新は未対応のまま（実装しない判断。issue の comment を参照）。
- main への統合・workflow の変更・正式公開は行っていない（不可の指示のまま）。

### 次に再開する手順
1. `gh pr list --repo unagents/kuroco --head docs/24-close-handoff` でこの追記の PR の状態を読む。merge は sam / sam-http の判断を受けてから行う。
2. `gh issue view 24 --repo unagents/kuroco --json state,closedByPullRequestsReferences` で #24 の状態と Development リンクを読む。
3. 親 #23 の合流・配布・後始末は親の担当。指示が来たら `check_messages` で読んでから着手する。

## 2026-12-29 08:46 JST 追記（最新）: 下流への共有と sam-http への報告を送信、PR #31 は判断待ち（#24）

対象 branch: `docs/24-close-handoff`（PR #31、base develop `d93eac4`）。worktree: `.git/kuroco-logs/fix24-doc-wt`。この節は 08:45 JST の追記より新しい。

### 実施した事
- 下流への共有: bantou PR #206 の担当（agent-messenger の peer `yg25996e`）へ message を送信した（sam-http の 2026-12-28T23:36Z の指示）。内容は、develop が `d93eac4` に進んだ事、候補 `09bb917` との差が `docs/auth-contract.md`（1 行）と `docs/handoff.md` だけである事、候補の `SHA256SUMS` が再計算で 2 件とも一致した事、「既存の候補 `09bb917` と digest はそのまま使える」という見立て、未実施の点。
- sam-http へ結果を報告した（完了した事、未達・未検証の事、判断を求める事 2 件）。
- この追記の PR #31 を作成した（未 merge）。

### 確認できた事実
- 2 件の送信は、道具の結果が `Message sent` だった。相手が読んだかは確認していない。返信はこの追記の時点で届いていない。
- PR #31 作成直後の読み戻し: #24 は CLOSED、`closedByPullRequestsReferences` は空。Actions の最新の run は `50967921564`（2026-12-22T03:59:18Z）のまま。develop `d93eac4`、main `cc5e1b7`。

### 判断待ち（sam / sam-http）
1. PR #31（`docs/handoff.md` の追記だけ）を develop へ通常 merge してよいか。
2. #24 の Development リンクを手動で補完するか、未補完のままにするか。本文の keyword での後付けは試していない。

### 未実施・未検証
- 08:45 JST の追記の「未実施・未検証」から変わっていない。

### 次に再開する手順
1. `check_messages` で sam-http の返信を読む。
2. merge の許可が在れば、`gh pr view 31 --repo unagents/kuroco --json state,headRefOid,files` で head と差分（`docs/handoff.md` だけ）を確かめ、`gh pr merge 31 --merge --match-head-commit <head>` で統合し、Actions の新しい run が無い事と main が `cc5e1b7` のままである事を読む。
3. 許可が無い間は merge しない。main・workflow・正式公開には触れない。

## 2026-12-29 08:48 JST 追記（最新）: PR #31 を未 merge で Close、Development リンクは未補完（#24）

対象 branch: `docs/24-close-handoff`（base develop `d93eac4`。PR #31 は未 merge のまま Close 済み）。worktree: `.git/kuroco-logs/fix24-doc-wt`。この節は 08:46 JST の追記より新しい。08:46 の追記の「判断待ち」2 件は、下の sam-http の判断で解消した。

### 受けた判断（sam-http、2026-12-28T23:47Z）
- PR #31 は引継ぎだけなので別 merge は不要。#24 の issue comment・既存記録が在れば未 merge で通常 Close する。不要枝の扱いは規約どおり。
- Development リンクは、自分の既存の権限と対応する UI / API の範囲でだけ補完してよい。ユーザーへ作業を依頼しない。出来なければ未補完として報告する。
- 親 #23 は OPEN のまま。正式公開は workflow の承認が未受領のため不可。

### 実施した事
- PR #31 を、理由の comment を付けて未 merge のまま Close した。
- 枝 `docs/24-close-handoff` は削除していない。この引継ぎ（08:45 JST 以降の節）は develop には無く、この枝にだけ在る。

### 確認できた事実
- #24 には終了条件の照合の comment が在る（https://github.com/unagents/kuroco/issues/24#issuecomment-8168120179）。#24 は `CLOSED / COMPLETED`。
- repo の文書（`docs/handoff.md` 以外の `AGENTS.md`・`CLAUDE.md`・`CONTRIBUTING.md`・`docs/*.md`）を「枝・branch・worktree・削除」で検索して、枝の削除の規約は見つからなかった。merge 済みの `feat/23-auth-contract`・`feat/24-auth-runtime`・`docs/24-auth-contract-busy` は remote に残っている。repo の `deleteBranchOnMerge` は false。
- Development リンク: GraphQL の mutation 名を `link|closing|development|connect` で絞ると、`createLinkedBranch`・`deleteLinkedBranch` と Project 用の 4 件だけで、issue と PR を結ぶものは無かった。PR #28 は本文に `Closes #24` が在るが `closingIssuesReferences` は空（base は `develop`、既定枝は `main`）。#24 の `closedByPullRequestsReferences` は 0 件。

### 未実施・未検証
- Development リンクは未補完。Web の画面からの手動リンクは、この session に browser の操作手段が無いため試していない。
- 08:45 JST の追記の「未実施・未検証」の他の項目は変わっていない。

### 次に再開する手順
1. `check_messages` で sam / sam-http の指示を読む。
2. この引継ぎを develop へ載せる指示が来たら、`git log origin/develop..origin/docs/24-close-handoff -- docs/handoff.md` で追記の commit を確かめ、新しい PR にするか `gh pr reopen 31` で戻す。
3. 親 #23 の合流・配布・後始末は親の担当。main・workflow・正式公開には触れない。

## 2026-12-29 09:15 JST 追記（最新）: board の bb-jb5679 へ現状を返信、sam-http へ結果報告（#24）

対象: repo unagents/kuroco、枝 `docs/24-close-handoff`（worktree `.git/kuroco-logs/fix24-doc-wt`）。この節が最新。上の 08:48 JST の節までは過去の経緯。

### 実施内容
- sam-http へ 23:47Z の指示の結果報告を送信した（PR #31 を未 merge で Close、枝は残置、Development リンクは未補完、develop 上の引継ぎは Close 前の追記が最新である事）。返信は未着。
- bantou-board の指示 bb-jb5679（旧 bb-2zd2v5 の質問整理と現状返信。再作業・新規指示なし）を 2026-12-29T00:13Z に受領し、board へ返信を送信した。code・PR・issue の変更はしていない。

### board へ返した整理（履歴の記録と最後の読み戻しに基づく）
- 回答済み: 配布経路は過去と同じ GitHub 候補方式（`candidates/<source SHA>/` に tgz・SHA256SUMS・SOURCE）、private:true 維持、npm publish・tag・Release なし。版数は 0.1.0。`[skip ci]`・workflow 設定変更・main への merge / push / tag は不可。#27 / #28 は Actions 起動なしで develop へ統合済み。#29 は版別 URL の同一視を現時点で認めず、コード変更なし（実証は #29 と bantou PR #206 に記録済み）。PR #31 は merge せず Close、枝は残す。
- 承認待ち: main の workflow の指定無効化の承認。Close 後の引継ぎ 3 節（とこの節）を develop へ載せるかどうか（当方から照会、未回答）。
- 未達: 実 Host での受入、正式配布、実 browser・実 Host・Bun での `busy` の検査、#24 と PR の Development リンク。

### 確認できた事実（08:48 JST の読み戻し時点。この節の作業では再取得していない）
- #24=CLOSED、#23=OPEN、#29=OPEN、PR #31=CLOSED（mergedAt は null）。develop=d93eac4、main=cc5e1b7。Actions の最新 run は 2026-12-22T03:59:18Z の 50967921564。

### 変更ファイル
- `docs/handoff.md`（この節の追記だけ）。

### 検証
- 実施: board と sam-http への送信は、道具の応答（Message sent）で確認した。
- 未実施: `d93eac4` からの tgz の作り直しと digest 比較、`09bb917` / `d93eac4` での受入の再実行、実 browser・実 Host・Bun での `busy` の検査。board の指示が再作業なしのため行っていない。

### 残作業・阻害要因
- main の workflow の承認が無い間は、main・workflow・正式公開に触れない。
- Development リンクは、GraphQL に該当の mutation が見当たらず、Web 画面の操作手段も無いため未補完。

### 再開の手順
1. `check_messages` で sam-http / bantou-board の返信を読む。
2. develop へ引継ぎを載せる指示が来たら、この枝（`docs/handoff.md` だけの差分）から PR を作り直す。
3. workflow の承認が来たら、その指示の範囲で正式配布の手順を確認してから進める。

## 2026-12-29 09:15 JST 追記（最新）: sam-http の回答を受領、develop への doc merge は不要、承認と実 Host 受入の通知待ち（#24）

対象: repo unagents/kuroco、枝 `docs/24-close-handoff`（worktree `.git/kuroco-logs/fix24-doc-wt`）。この節が最新。上の 09:15 JST の節までは過去の経緯。

### 実施内容
- sam-http の 2026-12-29T00:15:16Z の回答を受領した。code・PR・issue の変更、他者への送信はしていない。

### 確認できた事実（sam-http の回答の内容）
- Close 後の引継ぎの節は、Issue の Close 記録と未 merge の枝（この枝）で保全済みとし、develop への追加の doc merge は不要。09:15 JST の節で「承認待ち」とした「develop へ載せるかどうか」は、これで回答済み（載せない）。
- 新規作業なし。workflow の指定承認と実 Host 受入の通知が来るまで、goal 未完のままターンを終了してよい。

### 変更ファイル
- `docs/handoff.md`（この節の追記だけ）。

### 検証
- 実施: この節の追記後、既存部分が不変である事と、remote の枝の SHA を確認する（結果は commit 時の出力）。
- 未実施: #24 / #23 / #29 / PR #31 の状態の再取得（08:48 JST の読み戻しが最後）、`d93eac4` からの tgz の作り直しと digest 比較、実 browser・実 Host・Bun での `busy` の検査。

### 残作業・阻害要因（goal は未完）
- 承認待ち: main の workflow の指定無効化の承認。受領まで main・workflow・正式公開に触れない。
- 未達: 実 Host での受入、正式配布。
- 未補完: #24 と PR の Development リンク（GraphQL に該当の mutation が見当たらず、Web 画面の操作手段も無い）。

### 再開の手順
1. `check_messages` で sam-http / bantou-board の通知（workflow の指定承認、実 Host 受入）を読む。
2. workflow の承認が来たら、その指示の範囲で正式配布の手順を確認してから進める。
3. 実 Host 受入の通知が来たら、結果を #23 / 下流の担当と照合し、不一致が在れば根拠付きで sam-http へ報告する。
4. この枝を develop へ merge しない（sam-http の 00:15Z の回答）。

## 2026-12-31 02:26 JST 追記（最新）: 経路監査への回答と、board の bb-98fk0d への現状返信（#24）

対象: repo unagents/kuroco、枝 `docs/24-close-handoff`（worktree `.git/kuroco-logs/fix24-doc-wt`）。この節が最新。上の 2026-12-29 09:15 JST の節までは過去の経緯。

### 実施内容
- 2026-12-30T08:14:58Z: sam-http の経路監査（読み取りだけ、書込み禁止）を受領し、sam-http へ回答を送信した。監査が書込みを禁じていたため、その時点では引継ぎへ追記していない（この節で記録する）。
- 2026-12-30T17:24:43Z: bantou-board の指示 bb-98fk0d（発信元は sam-http）を受領し、現状を読み取って board へ返信を送信した。code・PR・issue・develop・main・workflow の変更はしていない。

### 確認できた事実
- 経路監査: 実 cwd は `/Users/koube/work/orchestration/kuroco`（枝 feat/5-integration）。AGENTS.md は `/Users/koube/work/AGENTS.md` だけで、cwd と 1 階層上には無い。broker は `http://192.168.1.202:7901`（mini10、v0.14.5）。bantou-board@0.9.0（l5xjc8hf）が list_peers で見えた。
- bb-98fk0d の内容: Actions は全面禁止で workflow は起動しない。既存 workflow の無効化は通常の issue / レビュー経路で対応し、未承認の main 直接変更・広範削除・保護設定の変更をしない。この枝の節は成果保全で、develop への重複追記は不要。PR #27 / #28 や配布が完了済みなら繰り返さない。
- 読み取り（2026-12-30T17:2xZ）: develop=d93eac4、main=cc5e1b7、この枝=1d5b29f（追記前）。#24=CLOSED、#23=OPEN、#29=OPEN。PR #27 / #28 / #30=MERGED（develop）、PR #31=CLOSED（mergedAt は null）。Actions の最新 run は 2026-12-22T03:59:18Z の 50967921564。tag は 0 件、`gh release list` の出力は空。候補の枝は `candidates/09bb917` ほか計 8 本。
- develop の `docs/handoff.md` は 08:40 JST の節が最新で、Close 後の内容（PR #31、Close 記録の comment URL、Development リンク、bb-jb5679）は 0 件。Close 記録は #24 の comment（issuecomment-8168120179）とこの枝に在る。
- 下流: bantou PR #206 は OPEN・未 merge（base `feat/kuroco-fixed-sdk-81`、最終更新 2026-12-28T23:39:26Z）。

### 変更ファイル
- `docs/handoff.md`（この節の追記だけ）。

### 検証
- 実施: sam-http・board への送信は道具の応答（Message sent）で確認した。上の状態は gh / git ls-remote の読み取りで確認した。
- 未実施: `d93eac4` からの tgz の作り直しと digest 比較、実 browser・実 Host・Bun での `busy` の検査、#23 の comment の確認（取得結果が空で、0 件か取得漏れかを切り分けていない）。

### 残作業・阻害要因（goal は未完）
- 正式配布（tag・Release・npm publish）は未実施。Actions は全面禁止。
- 実 Host での受入、下流 PR #206 の merge は未達。
- 既存 workflow の無効化の issue は未起票（指示が在れば起票する）。
- #29（版別 archive URL を直接渡す更新）は未対応のまま OPEN。
- #24 と PR の Development リンクは未補完。

### 再開の手順
1. `check_messages` で sam-http / bantou-board の通知を読む。
2. workflow の無効化は、指示が来たら issue を起票し、PR とレビューの経路で進める。main を直接変更しない。workflow を起動しない。
3. 実 Host 受入の通知が来たら、結果を #23 / 下流の担当と照合し、不一致が在れば根拠付きで sam-http へ報告する。
4. この枝を develop へ merge しない。develop へ同じ節を重複して追記しない。

## 2026-12-31 02:27 JST 追記（最新）: board の bb-wvqrgs を受領、Actions 廃止の issue は既存の #26（未起票の記載を訂正）（#24）

対象: repo unagents/kuroco、枝 `docs/24-close-handoff`（worktree `.git/kuroco-logs/fix24-doc-wt`）。この節が最新。上の 2026-12-31 02:26 JST の節までは過去の経緯。

### 訂正（上の 02:26 JST の節に対して）
- 02:26 JST の節の「既存 workflow の無効化の issue は未起票（指示が在れば起票する）」と、再開の手順 2 の「指示が来たら issue を起票し」は誤り。Actions 廃止の issue は既に unagents/kuroco #26 として在る。新しい issue を起票しない。

### 実施内容
- 2026-12-30T17:26:49Z: bantou-board の指示 bb-wvqrgs（発信元は sam-http）を受領した。#26 と枝の状態を読み取りで確かめた。code・PR・issue・develop・main・workflow の変更はしていない。issue の起票もしていない。

### 確認できた事実
- bb-wvqrgs の内容: Actions 廃止の issue は #26（OPEN）で、重複起票は禁止。#24 は CLOSED、PR #27 / #28 / #30 は develop へ merge 済み。引継ぎの枝は保全し、不要な反復と main の変更をしない。正式配布は無く、#23 / #29 と実 Host・下流は未完。現在の照会への担当返信は終了でよい。#26 等の後続の着手は、独立 issue と既存 clear 枠の正規割当で Sam が管理する。
- 読み取り（2026-12-30T17:2xZ）: #26 は OPEN、作成 2026-12-28T05:17:38Z、作成者 tamamushi、題は「GitHub Actions依存を全面廃止し非Actions実行経路へ移行」。本文（1188 文字）に `linux-acceptance.yml` と「終了条件」の語が各 1 件在る。本文の中身の精査はしていない。
- develop=d93eac4、main=cc5e1b7、この枝=353af6a（この節の追記前）。Actions の最新 run は 2026-12-22T03:59:18Z の 50967921564 のまま。
- bb-wvqrgs は枝の head を 1d5b29f と書いているが、02:26 JST の追記で 353af6a に進んでいた（この節でさらに進む）。1d5b29f までの履歴はそのまま含まれる。

### 変更ファイル
- `docs/handoff.md`（この節の追記だけ）。

### 検証
- 実施: #26 の状態と上の refs は gh / git ls-remote の読み取りで確認した。
- 未実施: `d93eac4` からの tgz の作り直しと digest 比較、実 browser・実 Host・Bun での `busy` の検査、#23 の comment の確認（取得結果が空で、0 件か取得漏れかを切り分けていない）。

### 残作業・阻害要因（goal は未完）
- 正式配布（tag・Release・npm publish）は未実施。Actions は全面禁止。
- 実 Host での受入、下流 bantou PR #206 の merge は未達。
- #23 と #29 は OPEN。#26 は OPEN で、この担当には未割当（着手は Sam の割当を待つ）。
- #24 と PR の Development リンクは未補完。

### 再開の手順
1. `check_messages` で sam-http / bantou-board の通知を読む。
2. #26 は割当が来てから着手する。新しい issue を起票しない。main を直接変更しない。workflow を起動しない。
3. 実 Host 受入の通知が来たら、結果を #23 / 下流の担当と照合し、不一致が在れば根拠付きで sam-http へ報告する。
4. この枝を develop へ merge しない。develop へ同じ節を重複して追記しない。
