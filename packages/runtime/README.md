# @kuroco/runtime

Kuroco v1 の runtime（docs/specification.md §2〜§4）。取得・検証・版別ストア・実行時の契約検証・ESM ローダー・DI・ライフサイクル。依存は `@kuroco/contract` と Node 組み込みモジュールだけ。

```ts
import { createKuroco } from '@kuroco/runtime'
const kuroco = createKuroco({ store: { dir, limits }, resolveSourceAccess, log })
```

## 構成
- `src/index.ts` `createKuroco`（inspectSource / preparePlugin / listModels / createAgent）
- `src/fetch.ts` 許可済み HTTPS の取得（リダイレクトは各段で許可を取り直す）
- `src/tar.ts` 上限つき gunzip と tar の検査（依存なし）
- `src/pack.ts` 索引・manifest・入口の検証（コードは読み込まない）
- `src/run.ts` 実行制御（状態・終端・中断・解放）

## 試験
repo のルートで実行する。PATH に `openssl`（試験用の自己署名証明書の生成）と `bun` が必要。
```
npm install
npm run typecheck
npm run test:node
npm run test:bun
```
試験は 127.0.0.1 の HTTPS サーバーから合成パック2版を取り込み、ストアは OS の一時ディレクトリ（repo の外）に置く。実秘密・実 API は使わない。

## 仕様が名前・値を定めていない箇所（本実装での選択）
- `store = { dir, limits }`。`limits` は `maxVersionListBytes` / `maxArchiveBytes` / `maxExtractedBytes` / `maxEntries` の4つで、すべて必須
- `resolveSourceAccess(url)` は `{ allowed, headers?, ca? }` を返す。版一覧・アーカイブ・リダイレクト先の URL ごとに呼び、ヘッダーはその URL にだけ付ける。リダイレクトは5回まで
- ストアの配置は `<dir>/packs/<版>/<os+cpu+libc+runtime>/<sha256>/`、作業用は `<dir>/tmp/`。既に在る置き場は再取得せず、索引と manifest を検証し直して使う
- `expectedDigest` が版一覧のダイジェストと違えば、取得せずに整合性失敗にする
- `preparePlugin`・`listModels`・`createAgent` は `target` をホストが指定した値のまま使い、実行中のプロセスとは照合しない（他対象の成果物も準備・照会できる）
- `agent.start` は準備済みの `target` を実行中のプロセスと照合する。os・cpu は一致、libc・runtime は対象が指定した時だけ一致を求め、合わなければコードを読まずに `unsupported/target_mismatch` の終端を返す。実行中のプロセスの対象は `detectHostTarget()` で得られる（libc は linux だけで調べ、判定できなければ libc を要求する対象は未対応）
- tar は通常ファイルとディレクトリだけ受け付ける（リンク・pax／GNU 拡張ヘッダーは拒否）。大文字小文字だけが違うパスも重複として拒否。権限ビットは使わない
- `agent.start` の開始失敗（未対応・契約不一致・ロード失敗・起動失敗）は reject せず、`failed` の終端1件を持つハンドルで返す。`requestId` が不正な時だけ reject する
- `probe` は `start` のたびに呼ぶ。`available: false` は `unsupported/unavailable`
- プラグインの `seq` は 0 起点の連番である事を検査し、ずれは契約不一致にする
- 中断・close を求めた後に、終端なしの終了や例外になった場合は `cancelled` で終端する
- `send` は、manifest のモードが `send: true` で、かつプラグインのハンドルが `send` を持つ時だけ公開する
- `hostDeps` は `log` と `requestApproval` だけをプラグインへ渡す
- 契約版（`contractVersion`）の照合は `start` 時に行う（準備時は `info.contractVersion` に載せるだけ）
