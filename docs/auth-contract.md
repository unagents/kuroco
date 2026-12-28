# 認証の共通契約（#23 AUTH-K）

状態: 契約候補（型・検査・合成 fixture）は #23。runtime の実装（試行管理・保護 store・MCP App adapter・`AgentInfo.auth`）は #24 で、11 節に書く。どちらも合成 fixture での検証だけで、実 Host・実 OAuth・実 CLI では未検証。
正本の型は `packages/contract/src/auth.ts`、fixture は `packages/contract/fixtures/auth/`、試験は `packages/contract/test/auth.ts`。

## 1. 前提（2026-12-28 の合意）

- `loadAgent(url, options): Promise<void>` は配布物の取得・検証・登録だけ。認証は行わない。
- 利用側は `kuroco.agents[name].auth`（`schema` / `status` / `authenticate`）だけを使う。認証のための最上位メソッドは足さない。
- `listAgents` / `createAgent` / `removeAgent` と `Model.query` / `abort` の既存契約は変えない。
- query・generate・update の実行中に認証画面を出さない。認証は設定段階の明示操作。

## 2. 責務

| 主体 | 持つ物 | 持たない物 |
|---|---|---|
| Plugin | 宣言 schema、個別の検証、OAuth の state / PKCE / redirect URI と code 交換・更新、CLI の起動・入力・停止 | Host の UI、試行の相関、保護 store の実装 |
| Kuroco | 入力の受付と schema 検査、試行の管理（相関・期限・取消・並行拒否）、保護保存、Plugin への利用時参照、共通 MCP App adapter | provider 固有の OAuth / CLI / GUI、特定の秘密管理製品への依存 |
| Host（Bantou / CodeGraph） | 表示、リンクを開く、秘密入力の受け取り、取消 | Plugin ごとの HTML・provider 分岐 |

## 3. 宣言（配布 manifest）

`agents.<name>.auth` は任意。`kuroco.agents[name].auth.schema` は Plugin のコードを import せずに読める。

```json
{ "entry": "./agent-a.mjs", "models": [{ "key": "Model A", "value": "model-a" }], "defaultModel": "Model A",
  "auth": { "methods": [
    { "type": "form", "id": "api-key", "label": "API key",
      "fields": [{ "key": "apiKey", "label": "API key", "type": "string", "required": true, "secret": true }] },
    { "type": "oauth", "id": "browser", "label": "Sign in with browser" },
    { "type": "deviceCode", "id": "device", "label": "Sign in with a device code" }
  ] } }
```

- `auth` 省略 = 認証の契約に未対応の Plugin（`schema` は `null`、状態は `unsupported`）。既存の rc.2 の manifest はそのまま通る。
- `methods` が空 = 認証不要（状態は `not_required`）。
- `oauth` / `deviceCode` は `type` / `id` / `label` だけ。URL・code・client の値・秘密の既定値は未知の欄として拒否する（実行時に Plugin が出す）。
- form の field は `key` / `label` / `type`（string | number | boolean）/ `required` / `secret`（必須。true は string だけ）/ `description`。
- `auth` を宣言したエージェントは、モデルの key に `auth` を使えない（`export_conflict`）。宣言しない既存 manifest は影響を受けない。

## 4. 利用側の I/F

```ts
interface AgentAuthHandle {
  readonly schema: AuthSchema | null
  status(): Promise<AuthStatus>
  authenticate(input: AuthInput, interaction?: AuthInteraction): Promise<AuthStatus>
}
interface AuthStatus { state: AuthState; method?: string; expiresAt?: string; detail?: string }
interface AuthInput { method: string; values?: Record<string, string | number | boolean> }
interface AuthInteraction {
  readonly supports: readonly AuthInteractionKind[]
  request(req: AuthInteractionRequest): Promise<AuthInteractionResponse>
  readonly signal?: AbortSignal
}
```

状態は 6 つで、互いに区別する: `unsupported`（未対応 Plugin）/ `not_required`（認証不要）/ `unconfigured`（未設定）/ `authenticated` / `expired`（期限切れ）/ `invalid`（無効）。
`AuthStatus` は未知の欄を拒否する。秘密専用の欄は無い。ただし `detail` は任意の文字列で、秘密を含まないことを型や検査では保証しない（7 節）。

`authenticate` の結末:

- 通常の結末は `AuthStatus` で返す（`authenticated`、資格が拒否された時の `invalid` など）。
- それ以外は `KurocoError` で拒否する。失敗分類は既存の 8 つのままで、code で判別する。

| code | 分類 | 意味 |
|---|---|---|
| `auth_unsupported` | unsupported | Plugin が未対応 |
| `auth_not_required` | unsupported | 認証不要のエージェントへの authenticate |
| `auth_interaction_unsupported` | unsupported | Host がその対話に未対応、または interaction なし |
| `auth_callback_unreachable` | unsupported | callback に到達できず、代替も無い |
| `auth_store_unavailable` | unsupported | 保護 store が接続されていない |
| `auth_input_invalid` | contract | 入力が schema に合わない |
| `auth_interaction_invalid` | contract | 対話の要求・応答が契約に合わない（種類の違う応答を含む） |
| `auth_status_invalid` | contract | Plugin が返した状態が契約に合わない |
| `auth_export_invalid` | contract | `defineAuth` を通していない export |
| `auth_attempt_conflict` | start | 同じ agent の試行が進行中 |
| `auth_failed` | run | Plugin の認証処理の失敗（非機密の文面だけ） |
| `auth_timeout` | run | 試行の期限切れ |
| `auth_cancelled` | aborted | 取消 |

## 5. 対話要求（Plugin → Host）

操作の要否は Plugin が決める。Host は `supports` に挙げた種類だけを実行し、未対応の種類は `auth_interaction_unsupported` になる。

| kind | 要求 | 応答 | 用途 |
|---|---|---|---|
| `openLink` | `url` | `opened` | ブラウザで URL を開く。https（userinfo なし）か loopback の http だけ |
| `callback` | `expiresAt?` | `reachable` | Plugin 側が承認 callback を待っている事の通知。受信は Plugin（CLI / SDK）が行う |
| `code` | `label?` | `code` | 認可 code の入力（callback に到達できない時の代替） |
| `deviceCode` | `userCode`, `verificationUri`, `verificationUriComplete?`, `expiresAt?` | `shown` | device code の表示 |
| `secret` | `fields` | `values` | 秘密入力 |

- callback 到達不可: Host が `reachable: false` を返したら、Plugin は `code` へ切り替えるか `auth_callback_unreachable` で明示して失敗する。黙って待ち続けない。
- 応答は対応する要求に照らして検査する。種類の違う応答・未知の欄・要求していない値は拒否する。

## 6. Plugin 側の I/F

```ts
import { defineAuth, defineModel } from '@kuroco/contract'
export const auth = defineAuth({
  async status({ agent, store }) { /* store.get() と実行先の状態から AuthStatus を返す */ },
  async authenticate(input, ctx) { /* 検証・OAuth・CLI ログイン。成功したら ctx.store.set(...) */ },
})
export const sonnet = defineModel((options) => ({
  async query({ prompt }, context) { const credential = await context.credential() /* 利用時参照 */ },
  async abort() {},
}))
```

- named export の名前は `auth` で固定。`defineAuth` を通していない export は受け付けない（型だけの準拠は通さない）。
- `AuthContext`: `attemptId` / `agent` / `signal`（取消と期限で abort）/ `expiresAt`（epoch ms）/ `supports` / `interact(req)` / `store`（`get` / `set` / `clear`）。
- CLI spawn 型は process の起動・入力・停止を Plugin が持ち、`signal` で止める。TS / SDK 型は実装の中で直接処理する。どちらも同じ `AuthImplementation`。
- 既存 CLI の正規の保存先を使う Plugin は、`store` へ秘密を複製しない。
- `context.credential()`（`QueryContext`）は、runtime がその model instance に束縛した agent の保護 store だけを読む。束縛は `createAgent` が生成のたびに行い、export・module 単位の共有状態は無い（同じ入口を共有する複数 agent でも、別 agent の秘密へは届かない）。runtime を通さない生成は `auth_store_unavailable`。

## 7. 秘密の非露出

- 宣言・`AuthStatus`・失敗の文面・検査の issue に、秘密・認可 URL・code を載せない。検査の issue は path と code と型だけで、入力の値を含めない（試験あり）。
- 上の項目のうち、`AuthStatus.detail` と失敗の文面（`auth_failed` ほか）は任意の文字列で、秘密を含まないことを型や検査では保証しない。載せないのは Plugin 作者の責務。Host へ通す範囲の限定は runtime（#24）で定め、分離は fixture で検証する。
- Plugin が未知の欄を付けた状態を返したら `auth_status_invalid` にし、利用側へ通さない（試験あり）。
- 保存先は agent ごとの保護 store だけ。`agents.json`・一般イベント・ログ・model へ出さない（保存と権限の実装は #24）。

## 8. 試行（#24 が実装する規約）

- 試行は agent ごとに同時に 1 つ。進行中の 2 つ目は `auth_attempt_conflict`。
- 終端はちょうど 1 回。取消は `auth_cancelled`、期限は `auth_timeout`。終端の後の入力・callback・応答は捨てる。
- 対話の応答は、その試行のその要求にだけ届ける。別の agent・別の試行・別の要求への配送は拒否する。
- 失敗・取消・期限の時は保護 store を変更しない。

## 9. 互換

- `auth` の無い manifest・`auth` export の無い Plugin は今までどおり動く。`schema` は `null`、`status()` は `unsupported`、`authenticate()` は `auth_unsupported`。
- `validateAssetManifest` は `auth` を任意の欄として受ける。rc.2 の runtime は台帳へ `entry` / `models` / `defaultModel` だけを写すので、この契約だけを入れても既存の登録・実行は変わらない（既存試験で確認）。
- 台帳（`agents.json`）へ宣言を保持する変更と `AgentInfo.auth` の追加は #24。

## 10. この契約候補で未確定・未検証の物

- 保護 store の暗号化の要否（#24 の実装は権限で守る平文の JSON。11.1）。
- 試行の期限を利用側が設定する公開の口（#24 は既定値と試験用の上書きだけ。11.2）。
- 共通 MCP App の HTML と実 Host の MCP Apps 実装との適合（11.3 の名前と HTML は #24 の候補で、実 Host では未実測）。
- 実 OAuth・実 CLI・実 Host（Bantou / CodeGraph）での実測。ここの試験は合成 fixture だけ。

## 11. runtime の実装（#24）

実装は `packages/runtime/src/auth.ts`（試行・保護 store）、`packages/runtime/src/sdk.ts`（台帳・`AgentInfo.auth`・model instance への束縛）、`packages/runtime/src/mcp-app.ts` と `mcp-app-html.ts`（共通 MCP App adapter）。試験は `packages/runtime/test/auth.ts`。

### 11.1 台帳と保護 store

- `loadAgent` は配布 manifest の `auth` 宣言を台帳（`agents.json`）へ写すだけで、認証は始めない。戻り値は `Promise<void>` のまま。
- `kuroco.agents[name].auth` は `schema`（台帳の宣言。Plugin を import せずに読める）/ `status()` / `authenticate(input, interaction)`。
- 保護 store は `<baseDir>/.kuroco/auth/<agent>.json`。dir は 0700、file は 0600 で、一時 file へ書いてから rename で置き換える。暗号化はしていない。
- 読み取りの時、他の利用者から読める権限の file・通常 file でない物は `auth_store_unavailable` にする（Windows では権限の検査をしない）。
- 保存には配布元（source）を一緒に記録し、配布元が違う登録へは秘密を返さない。
- Plugin の `store.set` / `clear` は試行の中に留め、試行が正常に終わった時だけ保護 store へ確定する。失敗・取消・期限では保護 store を変更しない。
- `createAgent` は、生成する model instance ごとに、その agent（配置先・名前・配布元）の保護 store の読み取りだけを束縛する。

### 11.2 試行

- 試行は配置先 + agent ごとに同時に 1 つ。2 つ目は `auth_attempt_conflict`。
- 既定の期限は 10 分（`auth_timeout`）。公開の設定項目は無く、試験用の上書き（`authTimeoutMs`）だけがある。
- Host の `interaction.signal` の abort は `auth_cancelled`。終端の後に届いた対話の応答は捨てる。
- Plugin・Host が投げた物のうち、認証の失敗コード以外は文面を引き継がず `auth_failed` に揃える。

### 11.3 共通 MCP App adapter

- 入口は subpath `@kuroco/runtime/mcp-app` の `createAuthMcpApp(kuroco, { supports? })`。`@kuroco/runtime` の実行時 export は `kuroco` だけのまま。
- 独立した MCP server ではない。Host が自分の MCP server へ、返り値の `tools` / `resources` / `callTool` / `readResource` を載せる。Host の終了時は `close()` で進行中の試行を取り消す。
- resource は `ui://kuroco/auth`（`text/html;profile=mcp-app`）の 1 枚だけ。画面は宣言（`AuthSchema`）と対話要求から組み立て、Plugin は HTML を出さない。

| tool | 見える先 | 役割 |
|---|---|---|
| `kuroco_auth_status` | model・app | 宣言と状態の照会（秘密を返さない） |
| `kuroco_auth_start` | app だけ | `agent` / `method` / `values` で試行を始める |
| `kuroco_auth_respond` | app だけ | `attemptId` / `requestId` / `response` で今の対話要求へ答える |
| `kuroco_auth_cancel` | app だけ | `attemptId` の試行を取り消す |

- 結果は経路を 2 つに分ける。
  - 通常応答（`content` / `structuredContent`）: model と ledger へ渡してよい物。agent 名、`state`（`interaction` / `done` / `failed` / `pending`）、対話の種類（`request.kind`）、状態（`status.state`）、失敗の `code` と分類だけ。
    - `state` の意味: `interaction` は対話要求が出ていて応答待ち、`done` は終端（`status` を伴う）、`failed` は終端（`error` を伴う）、`pending` は試行が進行中で、対話要求も終端もまだ無い状態。
    - 今の adapter では、`kuroco_auth_start` と `kuroco_auth_respond` は対話要求か終端が出るまで、`kuroco_auth_cancel` は終端まで待ってから返す。このため、この 3 つの tool の結果に `pending` は現れない。値は互換のため一覧に残している。
    - 共通の画面（`ui://kuroco/auth`）は `done` と `interaction` だけを分けて描き、それ以外の `state` は失敗の表示にする。`pending` 専用の表示は無い。
  - 表示用の値（`_meta['kuroco/auth/view']`、key は `AUTH_APP_HOST_VIEW_META_KEY`）: Host の画面にだけ渡す物。上に加えて `attemptId`、`requestId`、`request` の全体（認可 URL・device code）、`status` の全体（`detail` など）、失敗の文面、宣言（`schema`）。画面はここだけを読む。
- Host は `_meta` を model と ledger へ渡さない。`authAppModelResult(result)` が `_meta` を落とした結果を、`authAppHostView(result)` が表示用の値を返す。
- tool の引数を ledger へ記録する時は `authAppLedgerArguments(name, args)` を通す。`values` と `response` の中身を落とし、識別子と対話の種類だけを残す。
- 秘密の入力は app 専用の tool の引数でだけ受け、どちらの経路の結果へも返さない。
- 応答は、その試行（`attemptId`）のその要求（`requestId`）にだけ届ける。合わない応答・終端の後の応答と取消は `auth_interaction_invalid`。
- 失敗の時、通常応答は code と分類だけで、文面は表示用の値の `error.message` へだけ載せる。
- `supports` に無い種類の対話を Plugin が求めたら、その試行は `auth_interaction_unsupported` で終わる。

#### 画面が Host へ求める method と通知

共通の画面（`ui://kuroco/auth`）は、親 window（Host）と `postMessage` の JSON-RPC 2.0 でやり取りする。画面が実際に使うのは次の物だけ（`packages/runtime/src/mcp-app-html.ts`）。Host はこれらを受けられる必要がある。

| method / 通知 | 向き | 種別 | params | 画面が読む結果 | error の時の画面 |
|---|---|---|---|---|---|
| `ui/initialize` | 画面 → Host | request | `{ protocolVersion: '2026-01-26', appInfo: { name: 'kuroco-auth', version: '1' }, appCapabilities: {} }` | 中身は読まない（成功したかだけ） | 失敗を表示する。`ui/notifications/initialized` は送らない（「戻る」を押すと `kuroco_auth_status` を呼ぶ） |
| `ui/notifications/initialized` | 画面 → Host | 通知 | `{}` | 無し | 無し（送った直後に `kuroco_auth_status` を呼ぶ） |
| `tools/call` | 画面 → Host | request | `{ name, arguments }`。`name` は上の表の tool 4 つ | `result._meta['kuroco/auth/view']` だけ | 失敗を表示する |
| `ui/open-link` | 画面 → Host | request | `{ url }`。`openLink` の `url`、または `deviceCode` の `verificationUriComplete`（無ければ `verificationUri`） | 中身は読まない（成功したかだけ） | `openLink` は `opened: false` で応答する。`deviceCode` は何もしない |
| `ui/notifications/tool-result` | Host → 画面 | 通知 | `{ _meta: { 'kuroco/auth/view': { agents, … } } }` | `agents` が有る時だけ一覧を描き直す。ただし、開始の応答待ち・対話の画面・対話への応答や取消の応答待ちの間は、`agents` が有っても描き直さない（完了の表示・失敗の表示・一覧の表示の時は描き直す） | 形が合わない通知は無視する |

- request への応答は、画面が送った `id` と同じ `id` の物だけを受ける。`error` を持つ応答は失敗として扱い、Host の error の文面は画面に出さない。
- 画面は、`ev.source` が親 window でない message と、`jsonrpc` が `'2.0'` でない message を無視する。
- 応答が来ない時の期限は画面側に無い（待ち続ける）。
- `postMessage` の送り先と受信元（sam-http の判断 `bb-n4wuj6`: `'*'` の無条件の利用は不可）: 画面は親の origin を `location.ancestorOrigins[0]` から読む。取れた時（値が在り `'null'` でない）は、送り先をその origin に限り、`ev.origin` がその origin でない message を無視する。入れ子（Host → Sandbox proxy → 画面）の時は先頭（直近の親）を使う。取れない時（`ancestorOrigins` の無い環境、値が空、値が `'null'`（親が opaque origin、または iframe の `referrerpolicy` で伏せられた時）、読み取りが例外になる時）だけ `'*'` で送る。その時の受信は、通知も応答も `ev.source` が親 window である物に限り、応答はさらに画面が送った `id` と同じ物に限る。
- iframe の載せ方（sandbox の実値、View の実 origin）は、この節では定めていない（10 節の未確定に準じる。実 Host / 実ブラウザでの実測は未実施）。
