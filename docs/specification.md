# Kuroco フレームワーク仕様 v1

## 1. 目的と範囲
Kurocoは、異なるエージェント実装を同じ操作で使うための、ホスト製品に依存しないフレームワーク。配布物の発見・取得・検証・準備、manifestとモデルの照会、オンデマンドロード、依存の注入、実行ライフサイクルを持つ。ホストが「どの版・モデルを使うか」を決め、Kurocoが「どう準備して同じ口で実行するか」を仕切る。

- `packages/contract`：manifest／版一覧／設定スキーマ、公開I/F、イベント・失敗分類、適合性fixture。ホスト製品にも個別SDKにも依存しない。プラグインはこのパッケージの作者向けI/Fだけを開発・ビルド時に参照する。
- `packages/runtime`：取得、検証、版別ストア、実行時の契約検証、ESMローダー、DI、ライフサイクル。ホストはこのパッケージから `createKuroco` をimportする。
- 対象外：採用版の決定、管理UI、Center/Serverのカタログ同期、永続Workerキューと再送重複排除、認証の発行／保管、プレーンテキストの秘密転送、個別SDK選定、プロセスプール、利用枠回避、正式配布と本番更新。公式プラグインでも実装をKuroco本体へ入れない。

## 2. ホスト公開API
以下は規範となる呼び出し順と境界。名称・戻り値の意味を実装で揃える。非同期I/Oが必要な操作はPromise、予期される失敗は型付きのエラーとする。

```ts
const kuroco = createKuroco({ store, resolveSourceAccess, log })
const available = await kuroco.inspectSource(source)
const prepared = await kuroco.preparePlugin({
  source, version, target, expectedDigest, signal,
})
const models = kuroco.listModels(prepared.ref, pluginId)
const agent = kuroco.createAgent(prepared.ref, { pluginId, hostDeps })
const run = await agent.start({ requestId, mode, modelId, input, resumeRef }, signal)
for await (const event of run.events) { /* ホストがUI・保存・承認に接続 */ }
```

- `createKuroco` は設定を検証し、取得先解決・ストア・ロードキャッシュ・実行管理を一つのインスタンスに持つ。呼んだだけではネットワーク通信やプラグインコードの実行をしない。暗黙グローバルを使わない。
- `inspectSource` は版候補のメタデータだけ返す。採用はしない。`preparePlugin` は指定した完全一致版とターゲットを取得・照合・配置する。戻り値の `info` はカタログ用のシリアライズ可能な情報、`ref` は当該ホスト・当該runtimeでだけ使える不透明参照。別ホストは同じ取得先・版・ハッシュから自分の参照を再構成する。指定ハッシュがあれば必ず照合し、省略時は許可済み配布元の版一覧に掲載されたダイジェストを照合する。
- `listModels` は検証済みmanifest由来のモデルID・表示名・既定を返す。準備・一覧・キャッシュ先取りではコードを実行しない。`createAgent` は参照とIDを結び付け、共通ハンドルを返すだけ。実行コードのロードは最初の `start` 時に行う。表示用の静的能力と、認証・CLI有無等を含む実行時の可用性は分ける。実行前検査が必要なら `start` 内でプラグインの `probe` を呼び、管理画面の表示を理由にコードを自動実行しない。
- 実行ハンドルは `events`（AsyncIterable）、`send`（対応するモードのみ）、`interrupt`、`close` を持つ。セッション再開は `resumeRef` が明示された依頼だけ。ホストが設定したworkspace／許可／認証の制約を暗黙変更・拡張しない。

## 3. プラグイン作者I/Fと配布物
- 作者向け契約は `AgentPlugin.create(deps) → { probe, start }`。パックの入口は `AgentPlugin` に準拠する既定export。型チェックだけでは受入せず、runtimeがexport・生成インスタンス・runハンドル・イベント・契約版を実行時にも検証する。
- 同じアーカイブが複数pluginIdを含めるよう、ルート索引に `schemaVersion: 1` とpluginId→manifest相対パスを持つ。manifest v1は各pluginId・配布版・contractVersion・entrypoint・能力・ターゲット・モデルIDと表示名・固有設定の型と既定値を持つ。entrypointはパック内ESMファイルのみ。モデル番号・表示名の独自フォールバックはしない。
- 取得元は許可済みHTTPS版一覧JSON。v1は版、OS／CPU／必要なlibc・ランタイム、アーカイブ参照、アーカイブのSHA-256、対象pluginIdを持つ。新規は `.tar.gz` のビルド済み配布物だけ。許可された公開配布元または認証付き配布元を使い、HTTPS以外や許可外へのリダイレクトに認証を渡さない。アーカイブのスクリプトは実行せず、現地ビルド・パッケージマネージャ起動・未宣言依存のネット取得はしない。パス逸脱／絶対パス／リンク／重複／不正な形式は拒否。圧縮・展開サイズ・件数は有限のホスト設定を必須とし、超過時に適用しない。
- 版・対象・ハッシュで保管を分離。並行準備は同じキーでまとめ、検証済み置き場へ原子的に切り替える。破損・途中ファイルは公開しない。ロードは検証済みパック内の固定入口を `file:` URLで動的importし、同一成果物・同一pluginIdはロードをまとめる。異なる版は上書きしない。強制アンロードを初版で行わない。

## 4. Kurocoが担う実行制御
- 開始前にモデル・モード・型付き設定・渡す依存を照合する。未対応・取得失敗・整合性失敗・契約不一致・ロード失敗・起動失敗・中断を区別して返す。別版・別モデル・別プラグイン・別認証に代替しない。
- 状態は `starting → running → terminal → closed`。開始失敗・途中例外は共通の失敗として終端し、既に取得したハンドルの解放を試みる。終端は `completed / failed / cancelled` のいずれか1回、順序維持、終端後のイベントをホストへ渡さない。イベントの読み取りが終了したのに終端がなければ共通失敗で閉じる。中断とcloseは同じrunに対して冪等に扱う。
- `hostDeps` はログ、承認窓口等の限定された依存。承認の可否はホスト、SDK固有の操作とイベント変換はプラグイン、共通状態と検証はruntime。取得用資格情報は実行依存に入れない。DIはサンドボックスではない。
- 同一モジュールの再利用を許すが、依頼ID、出力、キャンセル、承認待ち、セッション状態は分離する。実行環境の使い捨て、毎回のプロセス起動は要求しない。協調しないコードの強制停止、ネイティブクラッシュ隔離、プロセス再起動をまたぐ一度限りの実行は保証しない。信頼済みコードのみロードする。

## 5. 配布と最初の受入
Kuroco自体はホストとアダプタの開発／ビルド依存。公開前は版付きの `contract` と `runtime` のアーカイブを成果物にする。完成したエージェントパックの運用時導入とは別であり、ホストの起動中にKurocoをnpmから入れ直さない。

- テスト用HTTPSからダミー2版を取り込み、NodeとBun単体実行ファイルで、repo外に後置きしたパックを同じI/Fで使う。モデル一覧取得までコードが走らず、必要な版・IDだけ起動する。
- 不正なmanifest／ハッシュ／パス、並行取得・並行ロード、二版併存、同一モジュールでの出力・キャンセル・承認分離、重複終端、起動時例外、close重複を合成fixtureで受入。実秘密・実API・実アカウントを使わない。
- contract/runtimeの版・ソースSHA・アーカイブのハッシュ・対応環境・検証結果を引き渡す。Kurocoに私有SDK・資格情報・本番の取得元を入れない。実エージェント、Bantouの統合、JAI SDKの配布は別の作業として扱う。

## 6. エージェント共通契約 v2：操作・対話・出力と状態
この節は契約 v2（`contractVersion: 2`）の仕様。#14 の決めを反映する。実装・版更新・候補の再発行は後続タスクで、この節を入れた時点の `packages/contract`・`packages/runtime`・既存候補は v1 のまま。§1〜§5 は v1 の記述として残す。

### 6.1 採用基準と範囲
- 共通契約に入れる基準は、ホストがエージェントを切り替えても同じ意味・操作・表示を必要とするか。全プラグインが今その値を出せる必要はない。出せる能力は宣言し、出せない値は同じ型の「未対応／不明」で表す。
- プラグインが元のSDKイベントを共通型へ変換する。runtime が型・順序・状態・応答との紐づけを検証する。ホストは Kuroco の型だけを読み、プラグイン名で分岐しない。画面構成・履歴の保存・許可ポリシーの保存はホストのまま。
- 汎用 `data`、SDK名別のイベント、未定義の拡張口は作らない。追加が必要な時は、ホストでの用途・入力元・対応可否・既存契約で表せない理由を別Issueで示してから型を決める。
- 質問・承認をテキスト出力や無視に暗黙変換しない。

### 6.2 イベントの型
全イベントは v1 と同じ `requestId`・`seq`（run 内で 0 からの連番）を持つ。v2 のスキーマも未知の `type`・未知の項目を拒否する。

```ts
/** 取得できない値。空文字・空オブジェクト・0 で代用しない。 */
type Known<T> = { known: true; value: T; truncated?: boolean } | { known: false }

// 応答の表示
type BlockKind = 'text' | 'reasoning_summary' // 後者は公開用の思考サマリー。内部の非公開推論は要求しない
interface MessageDeltaEvent { type: 'message.delta'; messageId: string; blockIndex: number; block: BlockKind; textDelta: string; parentCallId?: string }
interface MessageBlockEvent { type: 'message.block'; messageId: string; blockIndex: number; block: BlockKind; text: string; parentCallId?: string }

// ツールの実行と結果
interface ToolCalledEvent { type: 'tool.called'; callId: string; name: string; input: Known<JsonValue>; parentCallId?: string }
interface ToolFinishedEvent { type: 'tool.finished'; callId: string; outcome: 'succeeded' | 'failed' | 'denied' | 'interrupted'; output: Known<string>; parentCallId?: string }

// 進捗とライフサイクル
interface StateEvent { type: 'state'; state: 'starting' | 'idle' | 'running' | 'waiting_input' }
interface TurnEndedEvent { type: 'turn.ended'; result: 'completed' | 'failed' | 'cancelled'; reason?: string }
interface TaskEvent { type: 'task'; taskId: string; phase: 'started' | 'updated' | 'ended'; parentCallId?: string; summary?: string; result?: 'completed' | 'failed' | 'cancelled' | 'unknown' } // result は ended だけ
interface NoticeEvent { type: 'notice'; level: 'info' | 'warn' | 'error'; code: string; text: string } // text は安全に表示できる文面

// コンテキスト計測（今回のコンテキストだけ。セッション累積量・課金量を入れない）
interface ContextUsageEvent { type: 'context.usage'; usedTokens: number | null; limitTokens: number | null } // null は未計測／不明。両方 null なら出さない

// 承認と質問（6.3・6.4）
interface ApprovalRequestedEvent { type: 'approval.requested'; approvalId: string; kind: 'operation' | 'plan'; summary: string; operation: { name: string; target?: string; input: Known<JsonValue> } }
interface ApprovalResolvedEvent { type: 'approval.resolved'; approvalId: string; resolution: 'approved' | 'denied' | 'withdrawn' | 'expired' }
interface QuestionRequestedEvent { type: 'question.requested'; questionRequestId: string; questions: Question[] } // 1 件以上、順序を保つ
interface QuestionResolvedEvent { type: 'question.resolved'; questionRequestId: string; resolution: 'answered' | 'cancelled' | 'withdrawn' | 'expired' }

// run 終端は v1 の TerminalEvent のまま（completed / failed / cancelled を 1 回）
```

- `message.block` は同じ `messageId`・`blockIndex` の差分を確定する。確定後の差分は拒否する。差分を出せないプラグインは確定だけを出す。
- `tool.finished` は対応する `tool.called` の後に 1 回。`parentCallId` は既に出た `callId` を指す。
- `turn.ended` はターンの終わりで、run の終端ではない。`send` を受けるモードでは、`turn.ended` の後に次の入力を受け付ける。キャンセル（`cancelled`）と失敗（`failed`）を区別する。
- 割合の項目は持たない。ホストは `usedTokens` と `limitTokens` の両方が数値の時だけ割合を計算する。

### 6.3 操作の承認
- 承認の対象は一つの具体的な操作。`approvalId` は run 内で一意。`summary` は表示用の要約、`operation` はユーザーの判断に必要な操作名・対象・入力。計画の承認は `kind: 'plan'` で表す。
- 応答は v1 の承認窓口（`hostDeps.requestApproval`）のまま、意味は `approved: true | false`。runtime は紐づけと応答の形だけを扱い、何を許可するかは決めない。
- `approved: true` を返した操作だけを実行する。質問への回答、未回答、タイムアウト、中断、未知の ID、他 run の返答を許可として扱わない。同じ要求を二重に解決しない。
- 「今後も許可」（`remember`）の保存と適用はホストのポリシー。共通の応答に項目を置かない。ホストは覚えた方針に合う要求へ、ユーザーに問わずに `approved: true` を返す。
- SDK固有の `updatedInput` は共通承認の項目にしない。入力を変える時は、変更後の具体的な操作を新しい `approval.requested` として出し、その要求が承認された時だけ実行する。

### 6.4 質問と回答
```ts
type Question =
  | { id: string; text: string; answer: 'single' | 'multiple'; required: boolean; options: { id: string; label: string; description?: string }[] }
  | { id: string; text: string; answer: 'text'; required: boolean }

type QuestionReply =
  | { questionRequestId: string; outcome: 'answered'; answers: ({ questionId: string; optionIds: string[] } | { questionId: string; text: string })[] }
  | { questionRequestId: string; outcome: 'cancelled' }

// 実行ハンドル（ホスト → runtime → プラグイン）
answerQuestion(reply: QuestionReply): Promise<void>
```

- 質問はエージェント→ホストの `question.requested`、回答はホスト→プラグインの `answerQuestion`。`approved` や `send` に埋め込まない。選択肢から選ぶ質問と自由記述は別の型。
- runtime は次を拒否し、型付きの失敗を返す。拒否した回答はプラグインへ渡さない。

| 拒否する回答 | code |
|---|---|
| 未知の `questionRequestId`、他 run の ID | `question_unknown` |
| 解決済みの要求への回答（二重応答） | `question_already_resolved` |
| 中断・ターン終了・終端・close で失効した要求への回答 | `question_expired` |
| 未知・重複の質問 ID や選択肢 ID、単一選択への複数回答、必須回答の不足、型違い | `question_invalid_answer` |

- 取り消し（`outcome: 'cancelled'`）は回答と区別してプラグインへ渡す。プラグインはそれを回答や承認として扱わない。
- 質問で「今後も」に当たる選択肢を選んでも、それだけで操作を許可せず、ホストのルールも書き換えない。「A案/B案のどちらにする？」は質問、「提示した操作や計画を実行してよい？」は承認。

### 6.5 ID・応答待ち・中断・クローズの状態遷移
要求（承認・質問）は一つずつ次の状態を持つ。run の状態（§4 の `starting → running → terminal → closed`）とは別に数える。

| 現在 | きっかけ | 次 | 出るイベント |
|---|---|---|---|
| なし | プラグインが要求を出す（ID は run 内で未使用） | pending | `approval.requested` / `question.requested` |
| なし | 使用済みの ID で要求を出す | （run を契約違反の失敗で終端） | `terminal`（failed） |
| pending | ホストが応答（`approved` の返答、`answerQuestion` の answered / cancelled） | resolved | `*.resolved`（approved / denied / answered / cancelled） |
| pending | エージェント側が取り下げる（承認は窓口の signal の abort、質問はプラグインが `question.resolved` の `withdrawn` を出す） | resolved | `*.resolved`（withdrawn） |
| pending | `interrupt`、`turn.ended`、終端、`close` | resolved | `*.resolved`（expired）。`turn.ended`・`terminal` より前に渡す |
| resolved | ホストの応答・回答 | resolved のまま | なし。承認は許可にならず、質問は `question_already_resolved` / `question_expired` |

- `*.resolved` は runtime が出す。プラグインが出せるのは `question.resolved` の `withdrawn` だけで、他は拒否する。
- pending の要求が 1 件以上ある間、プラグインは `state: 'waiting_input'` を出す。無くなったら `running` へ戻す。
- 終端後・close 後は v1 と同じく何も渡さない。close 後の `answerQuestion` は `question_expired`。

### 6.6 どの層が検証するか
| 層 | 受け持つこと |
|---|---|
| プラグイン | SDKイベントから共通型への変換。SDKへの応答の組み立て（許可／拒否、回答の形）。取得できない値を `known: false`・`null` にする。能力の宣言 |
| runtime | イベントのスキーマ（未知の type・項目の拒否）、`seq` の連番、ID の一意性と相関（block・call・task・要求）、要求の状態遷移、`answerQuestion` の検証、能力と契約版の照合、宣言していない能力のイベントの拒否 |
| ホスト | 承認の可否、`remember` などのポリシーの保存と適用、タイムアウトの長さ、画面と履歴 |

### 6.7 対応能力と契約版
manifest v2 は v1 の `ModeCapability`（`id`・`send`）へ、モードごとに次を足す。

```ts
interface ModeCapabilityV2 {
  id: string; send: boolean
  approval: 'none' | 'optional' | 'required' // required: ホストの承認窓口が無ければ起動しない
  question: 'none' | 'optional' | 'required' // required: ホストが answerQuestion を使えなければ起動しない
  output: { messageDelta: boolean; reasoningSummary: boolean; toolInput: boolean; toolOutput: boolean; task: boolean; contextUsage: 'none' | 'used' | 'used_and_limit' }
}
```

- ホストは `start` で、応答できる対話（`interaction: { approval: boolean; question: boolean }`）と、必須とする能力を渡す。省略した時は「承認窓口の有無」「質問は不可」として扱う（v1 のホストと同じ）。
- 必須の不一致は、プラグインのコードを起動する前に型付きの失敗で返す。別モード・別プラグインへ代替しない。
- `optional` の能力をホストが受けられない時、runtime はプラグインへその旨を渡し、プラグインは要求を出さずに進める。出した時は契約違反の失敗で終端する。
- 任意の出力能力が欠ける時、ホストは同じ型の未対応／不明として表示する。別イベントや 0 値で埋めない。

| runtime が扱える版 | プラグインの `contractVersion` | ホスト | 結果 |
|---|---|---|---|
| 1 | 1 | v1 | 現行どおり（`output`・`approval`・`terminal`、Yes／No の承認） |
| 1 | 2 | v1 | `contract_version_mismatch` で起動前に失敗（[manifest.ts](../packages/contract/src/manifest.ts) の `assertContractVersion`） |
| 1・2 | 1 | v1 / v2 | v1 のスキーマで検証し、v1 のイベントをそのまま渡す。質問の能力は無い扱い。ホストが質問を必須にした時は起動前に失敗 |
| 1・2 | 2 | v2 | この節のとおり |
| 1・2 | 2 | v1（`interaction` を渡さない） | モードの `question` が `required` なら起動前に失敗。`optional`・`none` なら質問なしで動く。イベントは v2 の型なので、v2 の型を読めないホストは `start` で v1 のプラグインだけを選ぶ |

Node と Bun 単体実行ファイルの両方で、同じ fixture が同じ結果になることを受入条件にする。

### 6.8 Bantou の既存動作の仕分け（Claude / Codex）
コード位置は Bantou の commit `c925ea34a055e2844ba575f56998a3eb2a7885b0` に固定した。共通イベントの定義は [`runtime/events.ts`](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/runtime/events.ts)、承認の応答の定義は [`runtime/contract.ts`](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/runtime/contract.ts)。

| 既存動作 | Claude | Codex | 仕分け | v2 での維持 |
|---|---|---|---|---|
| 問いの種別 | `can_use_tool` を道具名で permission／question／plan に分ける（[`claude/interactive.ts` L59](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L59)、[`claude/normalize.ts` L509-L527](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L509-L527)） | app-server の request の method で分ける（[`codex/normalize.ts` L272-L294](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L272-L294)） | 操作承認／質問と回答 | permission・plan は `approval.requested`、question は `question.requested`。分けるのはプラグイン |
| 許可 | `behavior: "allow"`（[`claude/interactive.ts` L264-L270](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L264-L270)） | `accept`（[`codex/normalize.ts` L301-L305](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L301-L305)）。permissions の request は求められた permissions を返す（[`codex/normalize.ts` L306-L309](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L306-L309)） | 操作承認 | `approved: true` をプラグインが SDK の許可の形へ直す |
| 拒否 | `behavior: "deny"` と理由の文（[`claude/interactive.ts` L277-L279](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L277-L279)）。窓口の失敗も拒否 | `decline`。古い method は常に拒否（[`codex/normalize.ts` L298](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L298)） | 操作承認 | `approved: false`。拒否の理由の文は共通の項目にしない |
| 取り消し | `control_cancel_request` を `ask_resolved` の cancelled にする（[`claude/normalize.ts` L528-L531](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L528-L531)） | 返事なしを `cancel` にする（[`codex/normalize.ts` L303](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L303)、[`codex/interactive.ts` L212-L236](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/interactive.ts#L212-L236)） | 操作承認／質問と回答 | `*.resolved` の `withdrawn` / `expired` |
| 今後も許可 | `remember` と `permission_suggestions` がある時に `updatedPermissions` を返す（[`claude/interactive.ts` L266-L269](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L266-L269)） | `remember` の時に `acceptForSession`、permissions は `scope: "session"`（[`codex/normalize.ts` L304-L308](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L304-L308)） | ホスト方針 | ホストが方針を保存し、合う要求へ `approved: true` を返す。SDK側の「session の間は許可」は使わない（下の確認点 1） |
| 変更後の入力 | 許可の時に `updatedInput`（無ければ元の入力）を返す（[`claude/interactive.ts` L266](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L266)） | 返事に `updatedInput` を載せる型はある（[`codex/interactive.ts` L46-L50](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/interactive.ts#L46-L50)）が、SDKへの答え（[`codex/normalize.ts` L297-L325](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L297-L325)）には使っていない | アダプタ固有 | 共通承認に置かない。変更後の操作を新しい承認要求として出す（下の確認点 2） |
| 選択・自由回答 | 回答の label を `", "` で結び、`updatedInput.answers` で返す（[`claude/interactive.ts` L271-L276](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L271-L276)）。質問への allow は拒否にする（[`claude/interactive.ts` L265](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L265)） | 質問の id ごとに `answers` を配列で返す（[`codex/normalize.ts` L310-L321](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L310-L321)） | 質問と回答 | `answerQuestion` の選択肢 ID・テキストを、プラグインが SDK の形（label の連結、id ごとの配列）へ直す |
| 表示用出力 | [`claude/normalize.ts` L261-L265](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L261-L265) ほか（6.9） | [`codex/normalize.ts` L185-L238](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L185-L238) ほか（6.9） | 表示用出力 | 6.2 の型 |

レビューで確認したい点（この文書では決めていない）:
1. 「今後も許可」をホストだけで持つと、Claude の `updatedPermissions`・Codex の `acceptForSession` は使わなくなり、エージェントは同種の操作のたびに承認を求め、ホストが自動で返す形になる。ユーザーに見える動きは変わらない想定だが、実機では確かめていない。
2. Bantou のホストが許可の時に `updatedInput` を実際に変えて返す場面があるかは確認していない。ある場合、変更後の入力をプラグインへ渡す口は共通契約の外（ホストとプラグインの間）で決める必要がある。

### 6.9 Claude・Codex・JAI の対応表
同じ commit のコード位置。「未対応」は確認した変換元に無い物、「不明」は値を取得できない物。

| 共通契約 | Claude | Codex | JAI |
|---|---|---|---|
| `message.delta` | [`claude/normalize.ts` L344-L349](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L344-L349) | [`codex/normalize.ts` L229-L230](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L229-L230) | [`jai/normalizer.ts` L102](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L102) |
| `message.block`（text） | [`claude/normalize.ts` L261](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L261) | [`codex/normalize.ts` L185](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L185) | [`jai/normalizer.ts` L152](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L152) |
| `message.block`（reasoning_summary） | 未対応。thinking の block は本文が空で token 数だけ（[`claude/normalize.ts` L265](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L265)） | summary を出す（[`codex/normalize.ts` L189](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L189)） | 本文から分けた思考の文を出す（[`jai/normalizer.ts` L107](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L107)）。公開用サマリーに当たるかは未確認。当たらなければ未対応 |
| `tool.called` | [`claude/normalize.ts` L280](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L280) | [`codex/normalize.ts` L167](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L167) | [`jai/normalizer.ts` L164](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L164)。入力が空で来る経路（[`jai/normalizer.ts` L236](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L236)）は入力が不明 |
| `tool.finished` | [`claude/normalize.ts` L321](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L321)。中断は [`claude/normalize.ts` L239](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L239) | [`codex/normalize.ts` L202](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L202) | [`jai/normalizer.ts` L237-L247](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L237-L247)。結果の本文は空で出るので不明。denied・中断は出る |
| `state` | [`claude/normalize.ts` L356-L367](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L356-L367)、[`claude/normalize.ts` L432](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L432) | [`codex/normalize.ts` L212](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L212)。応答待ちは [`codex/interactive.ts` L216](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/interactive.ts#L216) | [`jai/normalizer.ts` L204](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L204)。応答待ちは [`jai/interactive.ts` L70-L77](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/interactive.ts#L70-L77) |
| `turn.ended` | [`claude/normalize.ts` L492](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L492) | [`codex/normalize.ts` L218](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L218) | [`jai/normalizer.ts` L248-L272](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L248-L272) |
| `task` | [`claude/normalize.ts` L372-L400](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L372-L400) | 未対応（`normalize.ts` に `task` を作る行が無い） | 未対応。子の実行は道具の呼び出しと結果として出る（[`jai/normalizer.ts` L208-L215](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L208-L215)） |
| `notice` | [`claude/normalize.ts` L190](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L190) | [`codex/normalize.ts` L163](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L163) | [`jai/normalizer.ts` L82](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L82) |
| `context.usage` | 使用量・上限を別経路で出す（[`claude/context-usage.ts` L34-L49](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/context-usage.ts#L34-L49)）。上限は不明の場合がある | [`codex/normalize.ts` L238](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L238)。上限は不明の場合がある | 使用量だけで、上限は常に不明（[`jai/context-usage.ts` L8](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/context-usage.ts#L8)）。能力の宣言は `contextUsage: false`（[`jai/interactive.ts` L19](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/interactive.ts#L19)）で、イベントとして出す箇所は未確認 |
| `approval.*` | [`claude/interactive.ts` L244-L281](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L244-L281) | [`codex/normalize.ts` L272-L309](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L272-L309) | [`jai/interactive.ts` L74-L97](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/interactive.ts#L74-L97)、[`jai/session.ts` L199-L224](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/session.ts#L199-L224)。計画の承認は未対応 |
| `question.*` | 道具名 `AskUserQuestion`（[`claude/normalize.ts` L515](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L515)） | `item/tool/requestUserInput`（[`codex/normalize.ts` L289-L290](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L289-L290)） | 道具名 `AskUserQuestion`（[`jai/interactive.ts` L81-L90](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/interactive.ts#L81-L90)） |

### 6.10 後続実装へ渡す受入ケース
合成 fixture だけを使う（実秘密・実API・実アカウントを使わない）。Node と Bun 単体実行ファイルの両方で同じ結果になること。

1. v1 のプラグインの Yes／No 承認が、v2 を扱える runtime でも v1 と同じ結果になる。
2. v2 の承認: `approved: true` の操作だけ実行する。`approved: false`、取り下げ、失効では実行しない。
3. 質問: 単一選択・複数選択・自由記述のそれぞれが、選択肢 ID・テキストでプラグインへ届く。
4. 質問の取り消しが回答と区別して届き、回答・承認として扱われない。
5. 中断後・ターン終了後・終端後・close 後の応答が、許可にも回答にもならない（`question_expired`）。
6. 別 run の ID・未知の ID への応答を拒否する（`question_unknown`）。別 run の状態は変わらない。
7. 二重応答の 2 回目を拒否し、プラグインへは 1 回だけ届く。
8. 不正な回答（未知・重複 ID、単一選択への複数回答、必須の不足、型違い）を `question_invalid_answer` で拒否する。
9. 未知の `type`・未知の項目・宣言していない能力のイベントを明示的に拒否し、run を契約違反の失敗で終端する。
10. 旧ホストと新プラグインの不一致: 質問が `required` のモードを起動前に失敗させる。v1 しか扱えない runtime は v2 のプラグインを `contract_version_mismatch` で拒否する。
11. 質問・承認がテキスト出力や無視に変換されない。
12. 不明の表現: 入力・結果を取得できない道具は `known: false`、上限不明のコンテキストは `limitTokens: null` で届き、0・空文字で届かない。
13. Claude・Codex・JAI を模した 3 種の合成 fixture を同じホスト consumer に流し、プラグイン名による分岐も生のSDKイベントも無しに、表示（本文、道具、進捗、コンテキスト）と制御（承認、質問、中断）ができる。

### 6.11 影響と後続作業の範囲
- この文書PRは仕様書だけを変える。実行コード、既存候補（`candidates/ddcb200…`）、下流は変えない。
- 後続で必要になる作業: `packages/contract` の v2 の型とスキーマ、manifest v2 の能力、`CONTRACT_VERSION` の更新、`packages/runtime` の要求の状態管理と `answerQuestion`、v1 プラグインの併存、6.10 の受入、contract／runtime の候補の再発行。
- #1: v2 の実装と候補の再発行が残作業に加わる。v1 の候補の受入結果は変わらない。
- Bantou #82・#91: 受入済みの v1 候補はそのまま使える。v2 へ移る時は、Bantou のプラグインが 6.8・6.9 の変換を受け持ち、ホストが `answerQuestion` と能力の照合へ対応する作業が要る。
