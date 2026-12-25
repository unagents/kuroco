# エージェント接合部の設計（#107・実装基準）
2026-12-23 01:44 JSTの依頼により、直前の設計議論をまとめて実装へ進めるための正本とする。旧試作は [前版](https://github.com/unagents/bantou/blob/87c97d1253b98a1354b6815ca753d0691908529f/packages/agent-bridge/docs/bantou-agent-class-design.md) に履歴として保存。旧LoadAgent、createKuroco、versions.json、試作だけの合格判定は本版を優先する。現行の [28分類](./bantou-agent-current-usage.md)・[対応表](./agent-execution-usage-mapping.md)・[メッセージ定義](./agent-message-formats.md) を実装・受入で照合する。本版の実装細部は担当が具体化して検査し、疑問はSamへ戻す。

## 1. 利用側 Kuroco SDK

### 1.1 目的と責務
Kurocoは設定時のプラグイン登録・削除と、実行時のモデルインスタンス生成という異なるタイミングを分離する。BantouはKuroco SDKをimportし、各エージェントpluginはKuroco Plugin Frameworkを実行時にimportする。出典：[確定した依存原則](https://github.com/unagents/kuroco/blob/main/docs/architecture.md)。SDK部（現runtime）と作者用Framework部（現contractを発展）は別の提供物とし、同じリポジトリで共通契約を管理する。Bantou固有のUI、履歴、セッション・権限の判断はBantouに残す。

### 1.2 環境設定と管理用manifest

Bantouの設定画面でユーザーがrepo/配布元のURLを指定し登録する場合にのみ、静的な登録処理を呼ぶ。実行時のqueryとは分離する。

```ts
await kuroco.loadAgent(url, options?) // 取得・検証・配置・管理用manifest更新
await kuroco.removeAgent(agentName, options?) // 管理用manifestから削除
```

- Kurocoはsingleton。配置先は `<baseDir>/.kuroco`（配下に agents.json と agents/ を管理する）。baseDir は親dirの絶対パスで、未指定なら起動時の作業dir。static configure(baseDir) で指定でき、`.kuroco` は Kuroco 側で付加する。loadAgent/removeAgentには同じ配置先を既定とする baseDir オプションを許容する。上書きした場合は利用側も同じ設定を明示して参照する（別台帳を暗黙に混ぜない）。
- 配布元はrepo URLまたは明示的な配布アーカイブURL。repoから現在提供されるリリースの対象アセットを解決する。公開されている既存配布経路を用い、曖昧なら対象アセットを明示できる。履歴一覧を自作しない。versions.jsonは持たない。取得元・対象OS/CPU・digestの明示的な対応および取得許可が必要。実バイトを検証してから展開し、認可済み配布元以外を読まない。
- アセットは1つのmanifest.jsonと1つ以上のエージェントのビルド済み入口（agent.mjs等）・依存ファイルを含む。asset自身のversionをmanifest.jsonに持つ。モデルのkeyは表示名兼参照キーで一意、valueは実モデル名（重複可）、defaultModelはkey。モデル定義は任意の `contextWindow`（トークン数）を持てる。設定情報の紐付けは既存仕様から必要なものだけを管理用manifestへ保持する。資格情報の実値は含めない。

配布アセットのmanifest.json:
```json
{
  "version": "1.0.0",
  "agents": {
    "agent-a": {
      "entry": "./agent-a.mjs",
      "models": [
        { "key": "Model A", "value": "model-a", "contextWindow": 200000 },
        { "key": "Model A (alias)", "value": "model-a", "contextWindow": 200000 }
      ],
      "defaultModel": "Model A"
    },
    "agent-b": {
      "entry": "./agent-b.mjs",
      "models": [{ "key": "Model B", "value": "model-b" }],
      "defaultModel": "Model B"
    }
  }
}
```

- 登録は取得時に配布manifestをパースし、全エージェント定義・モデルkey・既定値・入口・配置先の安全性を検証し、エージェントファイルを既定ディレクトリへ配置。その後、Kurocoが保持する単一の管理用manifestに、配布元・version・配置後の入口参照・models・defaultModel等をエージェント名でマージする。元の配布manifestを実行時に持ち回らない。
- 既存の同一配布元は更新できるが、別配布元が同じエージェント名を占有する場合は明示的な失敗にする。配置途中やdigest不一致・異常時は既存の管理用manifestを変更しない。管理用manifestは一時書き込みから置き換え、競合で既存登録を失わない。削除は台帳上の定義を物理的に削除し、共有アセットの他エージェントを壊さない。使用中の配布ファイルは実行中セッションが参照している間は保持する。
- 管理時に実行コードをimportしない。秘密の取得や実API呼び出しを行わない。台帳管理とファイル配置は同じSDKの配置設定を正本とする。cacheする場合は登録・削除・別プロセス更新の後に古い台帳を返さないこと。

#### モデル別コンテキスト上限（追加設計）

- 配布manifestの各 `models[]` に `contextWindow?: number` を任意指定できる。単位はtoken、意味はそのplugin経由で選択したモデルが1回の推論で扱えるコンテキスト全体（入力履歴・system/tool定義・出力/推論トークンを含む）の上限。セッション全体の累計使用量、maxTurns、最大出力トークン単独、リセッション実行閾値ではない。
- 既知の実効上限を正の安全な整数で宣言する。0・負数・小数・非有限値・文字列を拒否し、未確認時はフィールドを省略する。公称モデル上限より実行基盤側の上限が小さいと確認できるならその実効値とする。公称値から推測しない。
- `loadAgent` は登録時に値の形式を検証して管理用manifestにモデルkey単位で保持する。利用側は `kuroco.agents[name].models` の `ModelInfo.contextWindow` から、モデルの実行コードをimportせず取得する。モデルkey/value/defaultModelの既存規約を維持し、別名を実モデル名で勝手に統合しない。値未指定の既存manifestは互換とする。
- 上限の宣言はモデルのメタデータであり、自動リセッションや入力切り詰めをこのプロパティによってSDKに強制するものではない。実行時に取得した実測context/上限は既存のcontext messageと区別して扱い、不明な値を0や既定値で補完しない。利用側は宣言値を表示や予算判定に利用できる。
- 受入: 宣言あり/なし、正負・小数・非数値、モデル別/別名、登録・マージ・再読込・照会の保持、既存manifest互換、実行コードを読み込まない照会を検証する。今回の追加は仕様のみ。検証版rc.2を上書きせず、契約変更の次候補で実装する。

### 1.3 実行時のpublic I/F

```ts
const names = kuroco.listAgents()
const models = kuroco.agents[names[0]].models
const agent = await kuroco.createAgent(names[0], options)
const { query, abort } = agent[models[0].key]()
for await (const message of query({ prompt })) {
  // Bantouの既存会話管理へ渡す
}
```

```ts
type ModelKey = string
type ModelInfo = { key: string; value: string; contextWindow?: number }
type AgentInfo = { models: readonly ModelInfo[]; defaultModel: ModelKey }
type AgentExports = Record<ModelKey, () => Model>
interface KurocoSDK {
  readonly agents: Readonly<Record<string, AgentInfo>>
  listAgents(): string[]
  createAgent(name: string, options: Options): Promise<AgentExports>
  loadAgent(url: string, placement?: PlacementOptions): Promise<void>
  removeAgent(name: string, placement?: PlacementOptions): Promise<void>
}
```

`agents` は読み取り専用の照会名前空間であり、SDKのメソッド名とエージェント名の衝突を避けるために用いる。モデル一覧を取得するためのimportはしない。optionsの型は既存のClaude Agent SDK準拠の共通options（resume, sessionId, systemPrompt, permissionMode, mcpServers, cwd, env, allowedTools, disallowedTools, sandbox, outputFormat, maxTurns, canUseTool）とし、未対応項目は個々のpluginから明示する。シグナルや別の中断操作を新設しない。

#### 実行ターンの上限（追加設計）

`Options.maxTurns?: number` を `createAgent(name, options)` の共通オプションに追加する。Worker／Capの起動元から、エージェント実装の差し替えに依存せず同じ値を指定できるようにする。未指定時は既存動作、指定時は正の安全な整数のみ受理する（0・負数・小数・非有限値は禁止）。モデル生成時に他のoptionsと同様に束縛し、別インスタンスへ状態を共有しない。

- 1実行要求（1入力に対するモデル推論と、ツール結果を受けて続行する推論のまとまり）内で、実行先のモデル呼出回数に上限を設ける。単発入力ならqueryの実行全体、継続入力の場合は各入力から始まる実行要求ごと。ツールの個数・会話履歴の件数・自動リセッション閾値や時間制限ではない。サブエージェントなど別の実行実体の累積を親に重複加算しない。
- 各pluginが実行先のネイティブ上限設定または実際の推論開始前の制御に接合し、指定回数を超える新たなモデル呼出しを開始しない。実行先が上限を強制できない場合は明示的に未対応として拒否し、値を捨てたりプロンプト指示だけで強制できた扱いにしない。
- 上限までに正常完了した場合は通常のsuccess。上限に達して未完了なら `kind: "result", type: "error", reason: "max_turns"` で終了理由を明示し、成功・ユーザーによるabortとは区別する。継続入力ストリームは終了させない。完了した結果・証跡は保持し、意図しない追加実行・自動リセッションを起こさない。
- 受入: 未指定互換、指定値チェック、1回/複数回、上限ちょうどの成功、上限超過直前の停止、継続入力でカウンタ再開、別モデル/会話の隔離、対応不能の明示、実際のネイティブ実行先での制約確認。設計追加のみ。既存検証版rc.2の成果物は変更せず、実装・採番は後続の契約変更として扱う。

`createAgent` は名前から管理用manifestの入口を解決し、動的importする。戻されたモジュールのmanifestに対応する各named exportを検査し、指定optionsを束縛したモデル生成関数群を返す。利用側はkeyで1つを選択して生成する。モデル指定をoptionsへ混ぜず、モデルを選ぶときoptionsを再指定しない。モデルごとの実行実体は選んだ時点で生成され、実行はqueryにより始まる。モジュールのグローバルな設定を上書きせず、異なるoptionsでの複数createAgentを相互に独立させる。Promiseと衝突する予約キー（then）は拒否し、動的プロパティは自前の定義だけを解決する。

## 2. 作者側 Kuroco Plugin Framework

### 2.1 インターフェイス

```ts
interface Model {
  query(input: { prompt: Prompt }): AsyncIterable<Message>
  abort(): Promise<void>
}

interface PluginImplementation {
  query(input: { prompt: Prompt }, context: QueryContext): Promise<void>
  abort(): Promise<void>
}
interface QueryContext {
  messages(sessionId: string): MessageWriter
}
type ModelExport = (options: Options) => Model
function defineModel(create: (options: Options) => PluginImplementation): ModelExport
```

作者用Frameworkは実行時にimportし、defineModelを通じてnamed exportを生成する。共通Modelの生成・messageストリームの構築・順序と終了・形式検査をFrameworkが提供する。作者は共通型/出力queueを独自実装しない。vendor固有の実行実体の生成・制御・入力/出力差分変換は各plugin側。作者用Framework依存は型importだけでは合格しない。

```ts
// agent.mjs の外形。実装方法・生成関数内部は各pluginの責務
import { defineModel } from '@kuroco/contract'
export const sonnet = defineModel(options => ({
  async query({ prompt }, context) {
    // 実行済みのエージェントから実sessionIdとイベントを受け取る
    const out = context.messages(sessionId)
    await out.assistant_block({ messageId, index, block: 'text', text })
    await out.result({ type: 'success', finalText })
    // 実行の方法・入力継続の制御はplugin側
  },
  async abort() {
    // 現在のターンを中断する
  }
}))
```

これは外形例。パッケージ名は現行名（作者用contract / 利用側runtime）を利用し、意味のない追加クラスやラッパーを増やさない。実機コードは実値を受け取り、固定のテキスト・成功結果を返して合格扱いしない。

### 2.2 MessageWriter

```ts
type Payload<T> = Omit<T, 'kind' | 'sessionId'>
interface MessageWriter {
  user_message(body: Payload<UserMessageBody>): Promise<void>
  assistant_block(body: Payload<AssistantBlockBody>): Promise<void>
  tool_call(body: Payload<ToolCallBody>): Promise<void>
  tool_result(body: Payload<ToolResultBody>): Promise<void>
  task(body: Payload<TaskBody>): Promise<void>
  status(body: Payload<StatusBody>): Promise<void>
  context(body: Payload<ContextBody>): Promise<void>
  result(body: Payload<ResultBody>): Promise<void>
  notice(body: Payload<NoticeBody>): Promise<void>
}
```

[message定義](./agent-message-formats.md)の9種を共通契約の正本としてFrameworkから提供する。実行時にkind・sessionIdを自動付加し、対応する必須フィールドの形式を検査してストリームへ送る。入力・結果の関連IDを維持し、欠落値や未対応種類を推測・捏造しない。Toolの承認・質問は共通canUseToolのI/Fを各pluginが実際の実行先へ接合する。

queryは単発入力・開いた入力ストリームの両方を扱う。kind=resultはターンの結果通知、出力ストリーム終端はセッション終了と区別する。公開resultのtypeは`success | error | aborted`。従来の`interrupted`は旧実行系との接合境界でのみ変換する。abortは現在のターンを止めるが、継続入力ストリームを終了させない。出力・状態・結果の規約を満たす実装をFrameworkで共通化し、特定vendor向け分岐をSDKに持たない。

## 3. 実装順・受入条件

1. Kurocoの作者用Frameworkと利用側SDKを正式なpackagesへ実装。単独でビルド可能な候補を作り、固定コミット・配布物digest（未公開の検証用成果物可）を供給する。2つのI/Fの依存方向をコードと独立試験で証明。
2. Claude・Codex・JAIの対象プラグインをFramework経由で実装する。現行実行機構の再利用を優先。旧試作は素材に留める。JAIの非公開コード・資格情報・非公開URL・実配布物情報を公開repoへ転載しない。
3. Bantou #123で本番と同じWeb/Center/必要Serverコードを使う独立検証環境を起動。必要な接合変更のみ、既存UI・会話履歴・権限判断・リセッション・Worker等28分類を照合。生産環境には触れない。
4. 登録/更新/削除、取得時digest不正、複数agent入り1アセット、同モデル別名、配置パス切替、台帳整合、登録時importなし、model factoryの接合、異なるモデル・会話・optionsの独立、9種messageの生成と不正拒否、承認/質問、継続入力、abort後の続行、resume、終端、適切な未対応通知を検査する。利用側が同一コードで切替可能であることを比較。
5. mockと許可済みの既存実行環境での実SDK/CLIの結果を分ける。実機は既存承認範囲のみ、秘密を取得・表示・共有しない。追加権限・実APIの追加承認が必要な場合はSamへ。別LAN端末から本番同等サイトを確認しURL、commit、実測、未検証を報告。独立レビュー後の再検査を同一PRで行う。別OS等の対象範囲を明記し未確認を合格にしない。

旧 [Kuroco #21](https://github.com/unagents/kuroco/issues/21) のDraft試作と [Bantou #119](https://github.com/unagents/bantou/issues/119) の候補は接合形状の検証実績のみ。Frameworkをimportしていないため正式な受入は不合格。本版の検査を新しく行う。既存本番、既存PRの無断マージ、公開またはリリースは行わない。実装完走とは必要な候補のpush、検査、独立レビュー、独立サイト起動確認までを指す。
