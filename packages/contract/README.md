# @kuroco/contract

Kuroco v1 の契約（docs/specification.md §1〜§4）。型・実行時スキーマ・失敗分類・イベント・作者向け I/F・適合性 fixture。依存なし（devDependencies のみ）。

## 構成
- `src/` 型と実行時検証（`validateManifest` / `validatePackIndex` / `validateVersionList` / `validateEvent` / `resolveSettings` / 形状検査 / `checkEventSequence`）
- `fixtures/packs/v{1.0.0,2.0.0}` 合成アダプタ2版（素のESM `.mjs`、Node/Bun 共通）。`input.scenario` で正常・終端不足・重複終端・途中例外・開始例外・中断・close を表現
- `fixtures/invalid/*`, `fixtures/event-sequences/*` 異常系 fixture（`expect` は `path:code`）
- `fixtures/version-list.json` の sha256 はダミー値（実アーカイブのハッシュではない）

## 試験
```
npm install
npm run typecheck
npm run test:node
npm run test:bun   # PATH に bun が必要
```

## プラグイン作者向けの条件
仕様 §3（パッケージマネージャ起動・未宣言依存のネット取得はしない、entrypoint はパック内 ESM のみ）と §5（Bun 単体実行ファイルで repo 外パックを同じ I/F で使う）からの帰結。
- 配布物は自己完結にする。runtime は固定入口を file: URL で動的 import するだけで、依存の解決や取得はしない
- 配布アーカイブは、パックのルート（`index.json` を置いた dir）の中身を tar.gz にした物にする（例: `tar czf pack.tar.gz -C <パックのルート> .`）。`npm pack` の tgz は中身に `package/` 接頭辞が付き、ルートに `index.json` が無いので、そのままでは配布物にならない
- 依存は入口へ bundle するか、パック内のファイルを相対パスで import する。bare import は `node:` 組み込みだけにする
- native addon はパック内に置き、相対パスで読む
- 解決できない import は、runtime が型付きのロード失敗（`load`）として返す。準備時にコードの静的な走査はしない
- 入口の既定 export は `AgentPlugin`（`create(deps)` → `{ probe, start }`）。`start` が返す run は `events` / `send?` / `interrupt` / `close` を持ち、終端イベントはちょうど 1 回
- モードの id は自由な文字列。契約は語彙を固定しない。`start` は `mode` の完全一致だけを受け、別モードへ代替しない

## 仕様が名前・値を定めていない箇所（本実装での選択）
- `inspectSource` の `AvailableVersion.archive` は、版一覧 JSON の `archive` をそのまま返す（相対参照は相対のまま）。取得は従来どおり source・版・対象・`expectedDigest` で行い、この値を入力にしない。userinfo（`user:pass@`）を含む参照は版一覧の検査で不正（fixture: `invalid/version-list/credentials-in-url.json`・`url-empty-credentials.json`）
スキーマ確定後の変更は、親 Issue #1 へ影響を記録すること。
- ターゲットの値域: os は `process.platform` の値（aix|android|darwin|freebsd|linux|openbsd|sunos|win32）、cpu は `process.arch` の値（arm|arm64|ia32|loong64|mips|mipsel|ppc64|riscv64|s390x|x64）、libc=glibc|musl、runtime=node|bun（libc・runtime は省略 = 不問）。型と実行時検査の両方で固定
- capabilities = `{ modes: [{id, send}], resume }`、設定の型 = string|number|boolean
- 失敗分類: unsupported / fetch / integrity / contract / load / start / run / aborted
- イベント: output / approval / terminal（`seq` は run 内 0 起点の連番）
- ルート索引ファイル名・版一覧のフィールド名（`versions[].{version,target,archive,sha256,pluginIds}`）
- entrypoint は `.js`/`.mjs` のみ（Node が型解釈を誤らないため、fixture は `.mjs`）
- パスは `[A-Za-z0-9._/-]` のみ許可（%・?・#・空白・制御文字・`:`・`\` を拒否）。basename が拡張子だけのものも拒否
- settings キーは `[A-Za-z][A-Za-z0-9_]{0,63}`（`__proto__` を拒否）
- models は 1 件以上で、`default: true` はちょうど 1 件。0 件・既定無し・複数既定は不正 manifest
- 設定の `values`（任意）は選べる値の一覧で、`type` と同じ型・1 件以上・重複なし。`default` は `values` に含まれる事。`resolveSettings` は `values` 外の値を `enum` で拒否する
- ホスト公開APIの型（`src/host.ts`）: `PreparedInfo = { source, version, target, sha256, plugins: PluginInfo[] }`、`PluginInfo = { pluginId, version, contractVersion, capabilities, targets, models, settings }`、`listModels` は `ModelInfo[]`（= `{ id, displayName, default? }`）。取得元は `{ versionListUrl }`。型付き設定は `start` の依頼（`StartRequest.settings`）で渡す

## 作者用 Framework（defineModel）
plugin が実行時に import する I/F。`src/framework.ts`（defineModel・Options・Prompt）、`src/messages.ts`（9 種の message）、`src/asset.ts`（配布アセットの manifest の検査）。

```js
import { defineModel } from '@kuroco/contract'

const make = (model) => defineModel((options) => ({
  async query({ prompt }, context) {
    const out = context.messages(sessionId) // 実行先から得た実際の sessionId を渡す
    await out.status({ state: 'running', model })
    await out.result({ type: 'success', finalText: '...' })
  },
  async abort() {},
}))

const a = make('model_a')
export { a as 'Model A', a as 'Model A (alias)' }
```

- export の名前は manifest の `models[].key`。`value`（実モデル名）の名前の export は使われない。同じ `value` を指す別名も、それぞれの key で export する
- `defineModel` を通さない export（型だけ合わせた関数）は、利用側の `createAgent` が拒否する
- `Prompt` は `string | PromptBlock[] | AsyncIterable<PromptInput>`。`PromptBlock` は `{ type: 'text', text }` か `{ type: 'image', mediaType, data }`。image を扱えない plugin は notice か失敗で明示して拒否する（黙って落とさない。代わりの画像を作らない）
- `options` は深い複製を凍結した物が渡る（`canUseTool` は関数のまま）。plugin が入れ子の `env`・`mcpServers` を書き換えても、他の生成には伝わらない
- `canUseTool(toolName, input, request)` の `request` は `{ toolUseId?, title?, suggestions? }`。答えは `{ behavior: 'allow', updatedInput?, updatedPermissions? }` か `{ behavior: 'deny', message }`。「今後も許可」は、実行先が示した候補（`request.suggestions`）を allow の `updatedPermissions` へ入れて返す。Framework は `suggestions`・`updatedPermissions` の中身を見ず、変えない。扱えない plugin は notice か失敗で明示する。`request` に signal は無い
- `MessageWriter` は `user_message` / `assistant_block` / `tool_call` / `tool_result` / `task` / `status` / `context` / `result` / `notice` の 9 種。`query` の Promise の解決が出力 stream の終端、拒否は stream の失敗になる
- `result` の `type` は `success` / `error` / `aborted` の 3 値。`abort()` で止めたターンは `aborted` で結ぶ（旧値 `interrupted` は検査で拒否する）。`abort()` が止めるのは現在のターンだけで、継続入力の次のターンはそのまま続けられる。`tool_result` の `outcome`（`denied` / `interrupted`）は別の値域で、変えていない
- 利用側が出力 stream を読むのをやめると、実行中なら `abort` が呼ばれ、継続入力の iterator も終了する。以後の書き込みは `run/stream_closed`。同じターンで重なった `abort()` と読み止めは、plugin の `abort` を 1 回だけ呼ぶ（次のターン・次の `query` では改めて呼ばれる）
- 公開 I/F に signal / interrupt は無い。止める手段は `abort()` だけ
- 試験は `test/framework.ts`（`npm run test:node` / `npm run test:bun`）
