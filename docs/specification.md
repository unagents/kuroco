# Kuroco フレームワーク仕様 v1

> 設計原則（Kuroco SDK と Plugin Framework の責務境界、実行基盤としての位置づけ）は [architecture.md](architecture.md) を参照。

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
この節は契約 v2（`contractVersion: 2`）の仕様。#14 の決めを反映する。6.12 は、依頼単位の run と配布物の役割についての追補で、6.2・6.5・6.6・6.7・6.10・6.11 の該当箇所もそれに合わせて改めた。実装・版更新・候補の再発行は後続タスクで、この節を入れた時点の `packages/contract`・`packages/runtime`・既存候補は v1 のまま。§1〜§5 は v1 の記述として残す。

### 6.1 採用基準と範囲
- 共通契約に入れる基準は、ホストがエージェントを切り替えても同じ意味・操作・表示を必要とするか。全プラグインが今その値を出せる必要はない。出せる能力は宣言し、出せない値は同じ型の「未対応／不明」で表す。
- プラグインが元のSDKイベントを共通型へ変換する。runtime が型・順序・状態・応答との紐づけを検証する。ホストは Kuroco の型だけを読み、プラグイン名で分岐しない。画面構成・履歴の保存・許可ポリシーの保存はホストのまま。
- 汎用 `data`、SDK名別のイベント、未定義の拡張口は作らない。追加が必要な時は、ホストでの用途・入力元・対応可否・既存契約で表せない理由を別Issueで示してから型を決める。
- 質問・承認をテキスト出力や無視に暗黙変換しない。

### 6.2 イベントの型
全イベントは v1 と同じ `requestId`・`seq` を持つ。v2 のスキーマも未知の `type`・未知の項目を拒否する。

- プラグインが出すイベントの `seq` は、プラグイン側の流れで 0 からの連番。runtime が連続性を検査する（v1 の `seq_gap` のまま）。
- ホストへ渡す `seq` は runtime が振り直す。runtime が差し込むイベント（`approval.requested`、`*.resolved`、`state: 'waiting_input'`、pending が 0 件へ戻った時の `state: 'running'`。6.5）を含めて 0 からの連番になる。

```ts
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
/** 取得できない値は known: false の 1 方式で表す。null・空文字・空オブジェクト・0 で代用しない。 */
type Known<T> = { known: true; value: T } | { known: false }

// 応答の表示
type BlockKind = 'text' | 'reasoning_summary' // 後者は公開用の思考サマリー。内部の非公開推論は要求しない
interface MessageDeltaEvent { type: 'message.delta'; messageId: string; blockIndex: number; block: BlockKind; textDelta: string; parentCallId?: string }
interface MessageBlockEvent { type: 'message.block'; messageId: string; blockIndex: number; block: BlockKind; text: string; parentCallId?: string }

// ツールの実行と結果
interface ToolCalledEvent { type: 'tool.called'; callId: string; name: string; input: Known<JsonValue>; parentCallId?: string }
interface ToolFinishedEvent { type: 'tool.finished'; callId: string; outcome: 'succeeded' | 'failed' | 'denied' | 'interrupted'; output: Known<string>; parentCallId?: string }

// 進捗とライフサイクル
interface StateEvent { type: 'state'; state: 'starting' | 'idle' | 'running' | 'waiting_input' }
interface TurnEndedEvent { type: 'turn.ended'; result: 'completed' | 'failed' | 'cancelled'; failure?: Failure } // failure は v1 の Failure。failed の時は必須、他では持たない
interface TaskEvent { type: 'task'; taskId: string; phase: 'started' | 'updated' | 'ended'; parentCallId?: string; summary?: string; result?: Known<'completed' | 'failed' | 'cancelled'> } // result は ended の時は必須、他では持たない
interface NoticeEvent { type: 'notice'; level: 'info' | 'warn' | 'error'; code: string; text: string } // text は安全に表示できる文面

// コンテキスト計測。scope は測定対象で、今回のコンテキストだけ。セッション累積量・課金量を入れない
interface ContextUsageEvent { type: 'context.usage'; scope: 'current_context'; usedTokens: Known<number>; limitTokens: Known<number> } // 両方 known: false なら出さない

// 承認と質問（6.3・6.4）
interface ApprovalRequestedEvent { type: 'approval.requested'; approvalId: string; kind: 'operation' | 'plan'; summary: string; operation: { name: string; target?: string; input: Known<JsonValue> } }
interface ApprovalResolvedEvent { type: 'approval.resolved'; approvalId: string; resolution: 'approved' | 'denied' | 'withdrawn' | 'expired' }
interface QuestionRequestedEvent { type: 'question.requested'; questionRequestId: string; questions: Question[] } // 1 件以上、順序を保つ
interface QuestionResolvedEvent { type: 'question.resolved'; questionRequestId: string; resolution: 'answered' | 'cancelled' | 'withdrawn' | 'expired' }

// run 終端は v1 の TerminalEvent のまま（completed / failed / cancelled を 1 回）
```

- `message.block` は同じ `messageId`・`blockIndex` の差分を確定する。確定後の差分は拒否する。差分を出せないプラグインは確定だけを出す。
- `tool.finished` は対応する `tool.called` の後に 1 回。`parentCallId` は既に出た `callId` を指す。
- `turn.ended` はターンの終わりで、run の終端ではない。1 回の依頼（1 回の `start`）の中で、ターン（モデルの出力と道具の実行の 1 巡）は必要なだけ続く。`turn.ended` の後に、同じ run が次の依頼を受け付けることはない。次の依頼は新しい `start` で渡す（6.12）。キャンセル（`cancelled`）と失敗（`failed`）を区別し、失敗は v1 の `Failure` の分類で表す。
- `state` に「停止」「エラー」は置かない。run が止まった事・失敗した事は `terminal` で表し、ターンの失敗は `turn.ended` で表す（Bantou の `StatusBody` の `stopped`・`error` に当たる）。
- `turn.ended` から、同じ依頼の中の次のターンが始まるまでの状態は `idle`。`idle` は次の依頼の入力待ちを意味しない（6.12）。最終ターンの後の `idle` は、次のターンが続く事を意味しない（その後に `result` と `terminal` が続く）。プラグインは `turn.ended` の直後に `state: 'idle'` を出す。`waiting_input` は runtime が出す（6.5）。プラグインが出した `waiting_input` は契約違反（`plugin_event_forbidden`。6.6 の code 一覧）。
- 割合の項目は持たない。ホストは `usedTokens` と `limitTokens` の両方が `known: true` の時だけ割合を計算する。上限が不明の時に割合 0 を出さない。
- 宣言した能力（6.7）とイベントの関係:

| 能力の宣言 | イベント |
|---|---|
| `messageDelta: false` | `message.delta` を出さない |
| `reasoningSummary: false` | `block: 'reasoning_summary'` を出さない |
| `toolInput: false` | `tool.called` は出す。`input` は常に `known: false` |
| `toolOutput: false` | `tool.finished` は出す。`output` は常に `known: false` |
| `task: false` | `task` を出さない |
| `contextUsage: 'none'` | `context.usage` を出さない |
| `contextUsage: 'used'` | `limitTokens` は常に `known: false` |

  宣言と食い違うイベントは契約違反（`capability_violation`。6.6 の code 一覧）で、run を失敗で終端する。

### 6.3 操作の承認
- 承認の対象は一つの具体的な操作。`approvalId` は run 内で一意で、解決後も再利用しない。`summary` は表示用の要約、`operation` はユーザーの判断に必要な操作名・対象・入力。計画の承認は `kind: 'plan'` で表す。
- プラグインは v1 と同じ承認窓口 `hostDeps.requestApproval(req)` を呼ぶ。v2 の `ApprovalRequest` は `approval.requested` と同じ項目（`approvalId`・`kind`・`summary`・`operation`）を持つ。プラグインは `approval.*` のイベントを自分では出さない。出した時は契約違反（`plugin_event_forbidden`）。
- runtime は窓口を包んで要求の状態（6.5）を持つ。順序は次のとおり。
  1. `approval.requested` をホストのイベント列へ渡す。
  2. ホストの窓口を呼ぶ。
  3. 結果が決まったら `approval.resolved` をホストのイベント列へ渡す。
  4. プラグインへ決定を返す。
- 応答の意味は `approved: true | false` のまま。runtime は紐づけと応答の形だけを扱い、何を許可するかは決めない。
- `approved: true` を返した操作だけを実行する。質問への回答、未回答、タイムアウト、中断、未知の ID、他 run の返答を許可として扱わない。同じ要求を二重に解決しない。
- 取り下げ・失効した要求には、runtime がプラグインへ `approved: false` を返し、ホストの窓口へ渡した signal を abort する。その後にホストの窓口が `approved: true` を返しても捨てる。
- 「今後も許可」（`remember`）の保存と適用はホストのポリシー。共通の応答に項目を置かない。ホストは覚えた方針に合う要求へ、ユーザーに問わずに `approved: true` を返す。
- SDK固有の `updatedInput` は共通承認の項目にしない。入力を変える時は、プラグインが変更後の操作で新しい `approval.requested` を出し（新しい `approvalId` で窓口を呼ぶ）、その要求が承認された時だけ実行する。ホストが変更内容をプラグインへ伝える方法は共通契約の外。

### 6.4 質問と回答
```ts
type Question =
  | { id: string; text: string; answer: 'single' | 'multiple'; required: boolean; options: { id: string; label: string; description?: string }[] }
  | { id: string; text: string; answer: 'text'; required: boolean }

type QuestionReply =
  | { questionRequestId: string; outcome: 'answered'; answers: ({ questionId: string; optionIds: string[] } | { questionId: string; text: string })[] }
  | { questionRequestId: string; outcome: 'cancelled' }

type QuestionRejectCode = 'question_unsupported' | 'question_unknown' | 'question_already_resolved' | 'question_expired' | 'question_invalid_answer' | 'question_delivery_failed'
type AnswerResult = { accepted: true } | { accepted: false; code: QuestionRejectCode; message: string }

// 実行ハンドル（ホスト → runtime → プラグイン）
answerQuestion(reply: QuestionReply): Promise<AnswerResult>
```

- 質問はエージェント→ホストの `question.requested`（プラグインが出す）、回答はホスト→プラグインの `answerQuestion`。`approved` や `send` に埋め込まない。選択肢から選ぶ質問と自由記述は別の型。
- `questionRequestId` は run 内で一意で、解決後も再利用しない。`approvalId` とは別の名前空間で、同じ文字列でも衝突しない。
- runtime は `question.requested` 自体を検査する。`questionRequestId` の再利用、質問 0 件、同じ要求の中での質問 ID の重複、選択型の選択肢 0 件、選択肢 ID の重複は契約違反で、run を失敗で終端する（ID の再利用は `request_id_reused`、他は `question_request_invalid`。6.6 の code 一覧）。
- `answerQuestion` の拒否は run を失敗させない。ホストへ `accepted: false` と code を返し、拒否した回答はプラグインへ渡さない。v1 の失敗の分類（`FAILURE_CATEGORIES`）に新しい分類は足さない。複数に当たる時は表の上の行を返す。

| 順 | 拒否する回答 | code |
|---|---|---|
| 1 | 質問を扱わない run（v1 のプラグイン、モードの `question` が `none`、ホストが `interaction.question` を `false` で起動した） | `question_unsupported` |
| 2 | この run に無い `questionRequestId`（他 run の ID を含む） | `question_unknown` |
| 3 | 回答または取り消しで解決済みの要求への回答（二重応答）。解決済み優先: 解決した後にターン終了・終端・close を迎えた要求もこの行 | `question_already_resolved` |
| 4 | 回答も取り消しも受けないまま、取り下げ・中断・ターン終了・終端・close で閉じた要求への回答 | `question_expired` |
| 5 | 未知・重複の質問 ID や選択肢 ID、単一選択への複数回答、必須回答の不足、型違い | `question_invalid_answer` |
| 6 | 受理してプラグインへ渡したが、プラグインが失敗した | `question_delivery_failed` |

- 回答の検査:
  - 必須の質問は、単一選択なら選択肢 ID をちょうど 1 個、複数選択なら 1 個以上、自由記述なら 1 文字以上のテキストを要る。runtime は空白を削らない。
  - 必須でない質問は `answers` に載せずに省略できる。空の `optionIds`・空文字の `text` も省略として扱い、プラグインへはその質問の回答を載せずに渡す。
  - 単一選択への 2 個以上の選択肢 ID は、必須かどうかに関わらず拒否する。
- 受理した回答・取り消しは、プラグインへ 1 回だけ渡す。プラグインが受け取った後に、runtime が `question.resolved`（`answered` / `cancelled`）を出し、`accepted: true` を返す。プラグインは `answered` / `cancelled` を出さない（6.5）。プラグインが失敗した時は、v1 の途中例外と同じく run を失敗で終端し、要求は `expired` で閉じ、`question_delivery_failed` を返す。同じ回答を出し直しても受理しない。
- 取り消し（`outcome: 'cancelled'`）は回答と区別してプラグインへ渡す。プラグインはそれを回答や承認として扱わない。
- 質問で「今後も」に当たる選択肢を選んでも、それだけで操作を許可せず、ホストのルールも書き換えない。「A案/B案のどちらにする？」は質問、「提示した操作や計画を実行してよい？」は承認。

### 6.5 ID・応答待ち・中断・クローズの状態遷移
要求（承認・質問）は一つずつ次の状態を持つ。run の状態（§4 の `starting → running → terminal → closed`）とは別に数える。承認の状態は runtime が包んだ承認窓口で、質問の状態は `question.requested` と `answerQuestion` で追う。

| 現在 | きっかけ | 次 | ホストへ出るイベント |
|---|---|---|---|
| なし | プラグインが要求を出す（ID は run 内で未使用） | pending | `approval.requested` / `question.requested` |
| なし | 使用済みの ID で要求を出す | （run を契約違反 `request_id_reused` の失敗で終端） | `terminal`（failed） |
| pending | ホストが応答（`approved` の返答、`answerQuestion` の answered / cancelled） | resolved | `*.resolved`（approved / denied / answered / cancelled）。承認・質問とも runtime が出す |
| pending | エージェント側が取り下げる（承認はプラグインが窓口の signal を abort、質問はプラグインが `question.resolved` の `withdrawn` を出す） | resolved | `*.resolved`（withdrawn）。承認は runtime が出す。質問はプラグインが出した物を runtime が検査し、`seq` を振り直して渡す |
| pending | `interrupt`、`turn.ended`、終端、`close` | resolved | `*.resolved`（expired）。runtime が出し、`turn.ended`・`terminal` より前に渡す（`result` の後に残った要求の分は、`result` と `terminal` の間。6.12.2） |
| resolved | ホストの応答・回答 | resolved のまま | なし。承認の `approved: true` は捨て、質問は `question_expired` / `question_already_resolved` |

- `approval.*` と `*.resolved`（質問の `answered` / `cancelled` を含む）は runtime が出す。ホスト向けの `seq` の振り直しと、`turn.ended` より前に渡す順序を runtime が保証するため。対話のイベントでプラグインが出せるのは `question.requested` と、`question.resolved` の `withdrawn` だけで、他を出した時は契約違反（6.6 の code 一覧）で run を失敗で終端する。プラグインが出した `question.resolved` の `withdrawn` が、未知・解決済み・失効済みの要求を指す時も契約違反（`event_correlation_invalid`）。例: `interrupt` で runtime が `expired` にした直後の `withdrawn`。
- 契約違反で run を終端する時も、pending の要求は `*.resolved`（expired）を先に渡してから、`terminal`（failed）を渡す。違反したイベント自体は渡さない。
- `state: 'waiting_input'` は runtime が出す（pending を持つのは runtime のため）。pending の要求が 0 件から 1 件以上になった時に出し、応答・取り下げ・中断で 0 件へ戻って run が続く時に `running` を出す。`turn.ended`・終端・`close` による失効では `running` を出さない。プラグインは `waiting_input` を出さず、出した時は契約違反（6.6 の code 一覧）。pending が 1 件以上の間にプラグインが出した `state: 'running'` は、ホストへ渡さない（runtime の `waiting_input` を保つ）。pending が 0 件へ戻った時の `running` は runtime が出す。`turn.ended` で pending はすべて `expired` になるので、`turn.ended` の後は `idle`（6.2）。
- 終端後・close 後は v1 と同じく何も渡さない。close 後の `answerQuestion` は 6.4 の表の順で返す。close より前に回答・取り消しで解決した要求は `question_already_resolved`、close で閉じた要求は `question_expired`。

### 6.6 どの層が検証するか
| 層 | 受け持つこと |
|---|---|
| プラグイン | SDKイベントから共通型への変換。SDKへの応答の組み立て（許可／拒否、回答の形）。取得できない値を `known: false` にする。能力の宣言。ホストが応答できない対話の扱い（6.7）。`run.started`・`result` を出す事と、依頼の `options` を実装へ渡す事（6.12.2） |
| runtime | イベントのスキーマ（未知の type・項目の拒否）、プラグイン側の `seq` の検査とホスト向けの振り直し、ID の一意性と相関（block・call・task・要求）、承認窓口を包んだ要求の状態管理と `approval.*`・`*.resolved` の発行、`state: 'waiting_input'` と pending が 0 件へ戻った時の `state: 'running'` の発行、`question.requested` と `answerQuestion` の検証、能力・契約版・`interaction` の起動前の照合、依頼の設定とモードの `options` の起動前の照合（6.12.2）、`run.started`・`result` の個数・順序・`terminal` との整合の検査（6.12.2）、宣言と食い違うイベントの拒否 |
| ホスト | 承認の可否、`remember` などのポリシーの保存と適用、タイムアウトの長さ、画面と履歴 |

契約違反の code 一覧。v2 で足す契約違反は、どれも v1 の失敗の分類 `contract`（新しい分類は足さない）で、runtime が run を失敗で終端する。違反したイベントはホストへ渡さない。未知の `type`・未知の項目と `seq` の不連続（`seq_gap`）は、v1 の code のまま。

| code | 違反 | 節 |
|---|---|---|
| `plugin_event_forbidden` | プラグインが、runtime だけが出すイベントを出した（`approval.*`、`question.resolved` の `answered` / `cancelled` / `expired`、`state: 'waiting_input'`） | 6.2・6.3・6.5 |
| `request_id_reused` | 使用済みの `approvalId` / `questionRequestId` で要求を出した | 6.3・6.4・6.5 |
| `question_request_invalid` | `question.requested` の質問 0 件、質問 ID の重複、選択型の選択肢 0 件、選択肢 ID の重複 | 6.4 |
| `capability_violation` | 宣言した能力と食い違うイベントを出した（6.2 の表） | 6.2 |
| `interaction_violation` | 応答できない対話を始めた（承認窓口を呼ばないと決めた条件で呼んだ、`question` が `none` または `interaction.question` が `false` で `question.requested` を出した） | 6.7 |
| `event_correlation_invalid` | 相関の違反（確定後の `message.delta`、同じ `messageId`・`blockIndex` の重複した `message.block`、対応する `tool.called` の無い・2 回目の `tool.finished`、未出の `callId` を指す `parentCallId`、`started` より前の `task` の `updated` / `ended`、2 回目の `ended`、未知・解決済み・失効済みの要求を指す `question.resolved` の `withdrawn`、2 回目の `run.started`、プラグインの他のイベントより後の `run.started`） | 6.2・6.5・6.12.2 |
| `result_invalid` | `result` の違反（2 回目の `result`、`result` の無い `completed` の `terminal`、`result` の後にプラグインが出した `terminal` 以外のイベント（runtime が出す `expired` の解決は含まない。6.5）、`stop` と `terminal` の食い違い、`stop` が `failed`・`limit_reached` なのに `failure` が無い、`outputFormat` を渡した依頼の `completed` で `structuredOutput` が `known: false`） | 6.12.2 |

### 6.7 対応能力と契約版
プラグインは manifest v2 で、v1 の `ModeCapability` の `id` へ、モードごとに次を足して宣言する。v2 のモードは `send` を持たない（6.12.2。v1 の `send` は v1 のまま）。

```ts
interface OutputCapability { messageDelta: boolean; reasoningSummary: boolean; toolInput: boolean; toolOutput: boolean; task: boolean; contextUsage: 'none' | 'used' | 'used_and_limit' }
interface ModeCapabilityV2 {
  id: string // v2 のモードは send を持たない（6.12.2）。send が在る manifest v2 は検証で拒否する
  approval: 'none' | 'optional' | 'required' // required: ホストが承認に応答できなければ起動しない
  question: 'none' | 'optional' | 'required' // required: ホストが質問に応答できなければ起動しない
  output: OutputCapability
}
```

ホストは `start` の依頼（v1 の `StartRequest`）へ次を足して渡す。

```ts
interface StartRequestV2 extends StartRequest {
  hostContractVersions?: number[] // ホストが読める契約版。省略時は [1]
  interaction?: { approval: boolean; question: boolean } // ホストが応答できる対話。省略時は { approval: hostDeps.requestApproval が在るか, question: false }
  requiredOutput?: { messageDelta?: true; reasoningSummary?: true; toolInput?: true; toolOutput?: true; task?: true; contextUsage?: 'used' | 'used_and_limit' } // ホストが必須とする出力
}
```

- 実行ハンドルは、その run のイベントの契約版 `contractVersion`（1 か 2）を持つ。runtime は版を下げる変換も上げる変換もしない。
- runtime は、プラグインのコードを起動する前に manifest と依頼を照合する。不一致は v1 の失敗の分類 `unsupported` で返し、別モード・別プラグインへ代替しない。

| 不一致 | code |
|---|---|
| プラグインの `contractVersion` が `hostContractVersions` に無い | `host_contract_unsupported` |
| モードの `approval` / `question` が `required` で、`interaction` の対応する値が `false` | `interaction_unavailable` |
| `interaction.approval` が `true` で、`hostDeps.requestApproval` が無い | `interaction_mismatch` |
| `requiredOutput` をモードの `output` が満たさない | `output_capability_missing` |
| 依頼の設定（`options` の各項目、`resumeRef`）が、モードの `options` の宣言に無い（6.12.2）。例外: `options` の宣言を持たない v1 のモードへの `resumeRef` は、v1 の扱いのまま（この行に当たらない） | `option_unsupported` |

  runtime 自体が扱えない `contractVersion` は、v1 のまま `contract_version_mismatch`（分類 `contract`）。分類が分かれる理由: `contract_version_mismatch` は、プラグインの宣言する契約版が runtime と合わず、runtime がそのパックを検証できない場合。`host_contract_unsupported` は、パックと runtime は合っていて、このホストが読める版に無いだけの場合で、上の表の他の行と同じ起動前の能力の不一致（`unsupported`）として扱う。
- runtime は、照合した `interaction` をプラグインの `start` へ渡す。
- `approval` が `none` の時、および `optional` で `interaction.approval` が `false` の時、プラグインは承認窓口を呼ばない。承認が要る操作は実行せず、SDKへ拒否を返し、`tool.finished` を `outcome: 'denied'` で出し、`notice`（code `approval_unavailable`）を出す。窓口を呼んだ時は契約違反（`interaction_violation`）の失敗で終端する。
- `question` が `none` の時、および `optional` で `interaction.question` が `false` の時、プラグインは `question.requested` を出さない。エージェントの質問には既定値で答えず、取り消しとしてSDKへ返し、`notice`（code `question_unavailable`）を出す。`question.requested` を出した時は契約違反（`interaction_violation`）の失敗で終端する。
- 任意の出力能力が欠ける時、ホストは同じ型の未対応／不明として表示する。別イベントや 0 値で埋めない。

| runtime が扱える版 | プラグインの `contractVersion` | ホスト（`hostContractVersions`） | 結果 |
|---|---|---|---|
| 1 | 1 | v1（省略） | 現行どおり（`output`・`approval`・`terminal`、Yes／No の承認） |
| 1 | 2 | v1（省略） | `contract_version_mismatch` で起動前に失敗（[manifest.ts](../packages/contract/src/manifest.ts) の `assertContractVersion`） |
| 1・2 | 1 | v1（省略）／ v2（`[1, 2]`） | v1 のスキーマで検証し、v1 のイベントをそのまま渡す。`answerQuestion` は `question_unsupported` |
| 1・2 | 1 | v2（`[2]`） | `host_contract_unsupported` で起動前に失敗 |
| 1・2 | 2 | v1（省略） | `host_contract_unsupported` で起動前に失敗。v2 のイベントを v1 へ下げる変換はしない |
| 1・2 | 2 | v2（`[1, 2]` か `[2]`） | この節のとおり。`interaction`・`requiredOutput` の不一致は上の表の code で起動前に失敗 |

Node と Bun 単体実行ファイルの両方で、同じ fixture が同じ結果になることを受入条件にする。

### 6.8 Bantou の既存動作の仕分け（Claude / Codex）
コード位置は Bantou の commit `c925ea34a055e2844ba575f56998a3eb2a7885b0` に固定した。共通イベントの定義は [`runtime/events.ts`](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/runtime/events.ts)、承認の応答の定義は [`runtime/contract.ts`](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/runtime/contract.ts)。

| 既存動作 | Claude | Codex | 仕分け | v2 での維持 |
|---|---|---|---|---|
| 問いの種別 | `can_use_tool` を道具名で permission／question／plan に分ける（[`claude/interactive.ts` L59](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L59)、[`claude/normalize.ts` L509-L527](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L509-L527)） | app-server の request の method で分ける（[`codex/normalize.ts` L272-L294](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L272-L294)） | 操作承認／質問と回答 | permission・plan は `approval.requested`、question は `question.requested`。分けるのはプラグイン |
| 許可 | `behavior: "allow"`（[`claude/interactive.ts` L264-L270](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L264-L270)） | `accept`（[`codex/normalize.ts` L301-L305](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L301-L305)）。permissions の request は求められた permissions を返す（[`codex/normalize.ts` L306-L308](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L306-L308)） | 操作承認 | `approved: true` をプラグインが SDK の許可の形へ直す |
| 拒否 | `behavior: "deny"` と理由の文（[`claude/interactive.ts` L277-L279](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L277-L279)）。窓口の失敗も拒否 | `decline`。古い method は常に拒否（[`codex/normalize.ts` L298](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L298)） | 操作承認 | `approved: false`。拒否の理由の文は共通の項目にしない |
| 取り消し | `control_cancel_request` を `ask_resolved` の cancelled にする（[`claude/normalize.ts` L528-L531](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L528-L531)） | 返事なしを `cancel` にする（[`codex/normalize.ts` L303](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L303)、[`codex/interactive.ts` L212-L236](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/interactive.ts#L212-L236)） | 操作承認／質問と回答 | `*.resolved` の `withdrawn` / `expired` |
| 今後も許可 | `remember` と `permission_suggestions` がある時に `updatedPermissions` を返す（[`claude/interactive.ts` L266-L269](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L266-L269)） | `remember` の時に `acceptForSession`、permissions は `scope: "session"`（[`codex/normalize.ts` L304-L308](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L304-L308)） | ホスト方針 | ホストが方針を保存し、合う要求へ `approved: true` を返す。SDK側の「session の間は許可」は使わない（下の 1） |
| 変更後の入力 | 許可の時に `updatedInput`（無ければ元の入力）を返す（[`claude/interactive.ts` L266](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L266)） | 返事に `updatedInput` を載せる型はある（[`codex/interactive.ts` L46-L50](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/interactive.ts#L46-L50)）が、SDKへの答え（[`codex/normalize.ts` L297-L325](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L297-L325)）には使っていない | アダプタ固有 | 共通承認に置かない。プラグインが変更後の操作で新しい `approval.requested` を出す。ホストが変更内容を伝える方法は共通契約の外（下の 2） |
| 選択・自由回答 | 回答の label を `", "` で結び、`updatedInput.answers` で返す（[`claude/interactive.ts` L271-L276](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L271-L276)）。質問への allow は拒否にする（[`claude/interactive.ts` L265](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L265)） | 質問の id ごとに `answers` を配列で返す（[`codex/normalize.ts` L310-L321](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L310-L321)） | 質問と回答 | `answerQuestion` の選択肢 ID・テキストを、プラグインが SDK の形（label の連結、id ごとの配列）へ直す |
| 表示用出力 | [`claude/normalize.ts` L261-L265](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L261-L265) ほか（6.9） | [`codex/normalize.ts` L185-L238](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L185-L238) ほか（6.9） | 表示用出力 | 6.2 の型 |

review で確かめた事実と、実機では確かめていない点:
1. 今後も許可: Claude は `remember` と `permission_suggestions` がある時だけ `updatedPermissions` を返し、Codex は `acceptForSession`／`scope: "session"` を返す（上の表の位置）。v2 でホストだけが方針を持つと、エージェントは同種の操作のたびに承認を求め、ホストが自分の方針で自動で応じる形になる。ユーザーに見える動きが変わらないかは実機では確かめていない。
2. 変更後の入力: `updatedInput` を渡す経路は在る（`agent-conversation.ts` L98-L103、`jai/session.ts` L219-L222。質問の答えは `ask-broker.ts` L180・L201 で `updatedInput.answers`。review の確認）。同じ commit の UI で、入力を実際に変えて送る所は見つからなかった。

### 6.9 Claude・Codex・JAI の対応表
同じ commit のコード位置。「未対応」は確認した変換元に無い物、「不明」は値を取得できない物。

| 共通契約 | Claude | Codex | JAI |
|---|---|---|---|
| `message.delta` | [`claude/normalize.ts` L344-L349](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L344-L349) | [`codex/normalize.ts` L229-L230](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L229-L230) | [`jai/normalizer.ts` L102](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L102) |
| `message.block`（text） | [`claude/normalize.ts` L261](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L261) | [`codex/normalize.ts` L185](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L185) | [`jai/normalizer.ts` L152](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L152) |
| `message.block`（reasoning_summary） | 未対応。thinking の block は本文が空で token 数だけ（[`claude/normalize.ts` L265](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L265)） | summary を出す（[`codex/normalize.ts` L189](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L189)） | 未対応。出るのは本文の `<think>` を `think-split.ts` で分けた文で、公開用サマリーではない（[`jai/normalizer.ts` L107](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L107)） |
| `tool.called` | [`claude/normalize.ts` L280](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L280) | [`codex/normalize.ts` L167](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L167) | [`jai/normalizer.ts` L164](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L164)。入力が空で来る経路（[`jai/normalizer.ts` L236](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L236)）は入力が不明 |
| `tool.finished` | [`claude/normalize.ts` L321](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L321)。中断は [`claude/normalize.ts` L239](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L239) | [`codex/normalize.ts` L202](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L202) | [`jai/normalizer.ts` L237-L247](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L237-L247)。結果の本文は空で出るので不明。denied・中断は出る |
| `state` | [`claude/normalize.ts` L356-L367](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L356-L367)、[`claude/normalize.ts` L432](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L432) | [`codex/normalize.ts` L212](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L212)。応答待ちは [`codex/interactive.ts` L216](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/interactive.ts#L216) | [`jai/normalizer.ts` L204](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L204)。応答待ちは [`jai/interactive.ts` L70-L77](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/interactive.ts#L70-L77) |
| `turn.ended` | [`claude/normalize.ts` L492](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L492) | [`codex/normalize.ts` L218](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L218) | [`jai/normalizer.ts` L248-L272](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L248-L272) |
| `task` | [`claude/normalize.ts` L372-L400](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L372-L400) | 未対応（`normalize.ts` に `task` を作る行が無い） | 未対応。子の実行は道具の呼び出しと結果として出る（[`jai/normalizer.ts` L208-L215](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L208-L215)） |
| `notice` | [`claude/normalize.ts` L190](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L190) | [`codex/normalize.ts` L163](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L163) | [`jai/normalizer.ts` L82](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/normalizer.ts#L82) |
| `context.usage` | 使用量・上限を別経路で出す（[`claude/context-usage.ts` L34-L49](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/context-usage.ts#L34-L49)）。上限は不明の場合がある | 未対応（未確認）。`total.totalTokens` はセッションの累計の恐れがあり、現在のコンテキストの量と確かめられるまで `context.usage` に使わない（[`codex/normalize.ts` L238](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L238)）。上限が無い時に出る `percentage` 0 も使わない | 未対応。使用量は会話のストリームとは別の usage メッセージで来る（`session-child.ts` L32・L84-L91。review の確認）。single の時だけ `usedTokens` があり、上限・割合は null（[`jai/context-usage.ts` L8](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/context-usage.ts#L8)）。ハンドルの能力は `contextUsage: false`（[`jai/interactive.ts` L19](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/interactive.ts#L19)） |
| `approval.*` | [`claude/interactive.ts` L244-L281](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/interactive.ts#L244-L281) | [`codex/normalize.ts` L272-L309](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L272-L309) | [`jai/interactive.ts` L74-L97](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/interactive.ts#L74-L97)、[`jai/session.ts` L199-L224](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/session.ts#L199-L224)。計画の承認は未対応 |
| `question.*` | 道具名 `AskUserQuestion`（[`claude/normalize.ts` L515](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/claude/normalize.ts#L515)） | `item/tool/requestUserInput`（[`codex/normalize.ts` L289-L290](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/codex/normalize.ts#L289-L290)） | 道具名 `AskUserQuestion`（[`jai/interactive.ts` L81-L90](https://github.com/unagents/bantou/blob/c925ea34a055e2844ba575f56998a3eb2a7885b0/packages/agent-bridge/src/plugins/jai/interactive.ts#L81-L90)） |

### 6.10 後続実装へ渡す受入ケース
合成 fixture だけを使う（実秘密・実API・実アカウントを使わない）。Node と Bun 単体実行ファイルの両方で同じ結果になること。

1. v1 のプラグインの Yes／No 承認が、v2 を扱える runtime でも v1 と同じ結果になる。
2. v2 の承認: `approved: true` の操作だけ実行する。`approved: false`、取り下げ、失効では実行しない。
3. 質問: 単一選択・複数選択・自由記述のそれぞれが、選択肢 ID・テキストでプラグインへ届く。必須でない質問の省略・空の回答は、回答なしとして届く。
4. 質問の取り消しが回答と区別して届き、回答・承認として扱われない。
5. 中断後・ターン終了後・終端後・close 後の応答が、許可にも回答にもならない（未解決のまま閉じた質問は `question_expired`。回答・取り消しで解決した後にターン終了・終端・close を迎えた質問は、解決済み優先で `question_already_resolved`）。失効後に遅れて返った `approved: true` は捨てられ、操作は実行されない。
6. 別 run の ID・未知の ID への応答を拒否する（`question_unknown`）。別 run の状態は変わらない。
7. 二重応答の 2 回目を拒否し（`question_already_resolved`）、プラグインへは 1 回だけ届く。
8. 不正な回答（未知・重複 ID、単一選択への複数回答、必須の不足、型違い）を `question_invalid_answer` で拒否する。拒否で run は失敗しない。複数の拒否に当たる回答は 6.4 の順の code になる。
9. 未知の `type`・未知の項目・宣言と食い違うイベントを明示的に拒否し、run を契約違反（分類 `contract`）の失敗で終端する。宣言と食い違うイベントの code は `capability_violation`、相関の違反は `event_correlation_invalid`。未知の `type`・項目は v1 の code のまま。
10. 契約違反の code（6.6 の一覧）: `approvalId`・`questionRequestId` の再利用は `request_id_reused`、質問 0 件・選択肢 0 件・ID の重複がある `question.requested` は `question_request_invalid`、プラグインが出した `approval.*`・`question.resolved` の `answered` / `cancelled` / `expired`・`state: 'waiting_input'` は `plugin_event_forbidden` で、どれも分類 `contract` の失敗で終端する。同じ文字列の `approvalId` と `questionRequestId` は衝突しない。
11. 順序: 中断・ターン終了・終端で閉じた要求の `*.resolved`（expired）が `turn.ended`・`terminal` より前に届く。承認は `approval.requested` → 窓口の呼び出し → `approval.resolved` の順。質問は `question.requested`（プラグイン）→ `answerQuestion` → プラグインへの受け渡し → `question.resolved`（`answered` / `cancelled`。runtime が出す）→ `accepted: true` の順。プラグインが出した `withdrawn` はそのまま届く。ホストへ届く `seq` は、runtime が差し込んだイベントを含めて 0 からの連番。
12. 旧ホストと新プラグインの不一致: `hostContractVersions` を渡さないホストに v2 のプラグインを、起動前に `host_contract_unsupported` で失敗させる。v1 しか扱えない runtime は v2 のプラグインを `contract_version_mismatch` で拒否する。どちらもプラグインのコードは走らない。
13. `interaction` の不一致: `required` の承認・質問に応答できないホストは `interaction_unavailable`、`interaction.approval` が `true` で窓口が無い依頼は `interaction_mismatch`、`requiredOutput` を満たさないモードは `output_capability_missing` で、起動前に失敗する。
14. `optional` で応答できないホスト、およびモードが `approval: 'none'` / `question: 'none'` の時: 承認が要る操作は実行されず、`tool.finished` が `denied` で届き、`notice`（`approval_unavailable`）が出る。質問は既定値で答えられず、取り消しとして扱われ、`notice`（`question_unavailable`）が出る。この時に窓口を呼ぶ・`question.requested` を出すプラグインは、契約違反（`interaction_violation`）の失敗で終端する。
15. 質問・承認がテキスト出力や無視に変換されない。
16. 不明の表現: 入力・結果を取得できない道具、上限不明のコンテキストは `known: false` で届き、0・空文字・割合 0 で届かない。
17. `turn.ended` の後の状態は `idle`。`waiting_input` は runtime が出す: pending が 0 件から 1 件以上になった時に届き、応答・取り下げ・中断で 0 件へ戻って run が続く時に `running` が届く。プラグインが出した `waiting_input` は `plugin_event_forbidden` で終端する。`turn.ended` の `failed` は `Failure` の分類を持つ。
18. 受理した回答の受け渡しでプラグインが失敗した時、`question_delivery_failed` が返り、run は失敗で終端する。
19. Claude・Codex・JAI を模した 3 種の合成 fixture を同じホスト consumer に流し、プラグイン名による分岐も生のSDKイベントも無しに、表示（本文、道具、進捗、コンテキスト）と制御（承認、質問、中断）ができる。
20. v2 を扱える runtime × v1 のプラグイン × `hostContractVersions` が `[2]` だけのホスト: 起動前に `host_contract_unsupported`（分類 `unsupported`）で失敗し、プラグインのコードは走らない。
21. v1 のプラグイン × v2 のホスト（`hostContractVersions` が `[1, 2]`）: v1 のイベントのまま動き、`answerQuestion` は `question_unsupported` を返す。run は失敗しない。
22. 依頼単位の run: 1 回の `start` が 1 回の依頼で、複数のターン（`turn.ended` が 2 回以上）を経て、`result` → `terminal` の順で終わる。最終ターンの後の `idle` の後に、次のターンは始まらない。v2 の run のハンドルは型として `send` を持たない（否定の主張なので、実行ではなく型・API の確認で確かめる）。モードに `send` が在る manifest v2 は検証で拒否される。
23. option の未対応: モードの `options.permissionModes` に在る `permissionMode` を渡した依頼は起動し、その値がプラグインへ届く。無い値を渡した依頼は、起動前に `option_unsupported`（分類 `unsupported`）で失敗し（`start` は reject せず、`run.started` も `result` も無い failed 終端の run が返る）、プラグインのコードは走らない。`false` の項目に当たる `cwd`・`mcpServers`・`outputFormat`、`resume: false` のモードへの `resumeRef` も同じ。黙って無視しない。別の値へ代替しない。`permissionMode` を渡さない依頼は、合成 fixture の最も狭い既定で動く。v1 のプラグインへ `options` を渡した依頼は `option_unsupported` で失敗する。v1 のプラグインへ `resumeRef` だけを渡した依頼（`options` なし）は `option_unsupported` にならず、v1 の扱いのまま起動する。
24. 開始時の続きの ID: `run.started` が、プラグインの最初のイベントとして、プラグインの出す `state` より前に 1 回だけ届く。続きの ID を取得できないエージェントでは `known: false` で届き、空文字で届かない。2 回目の `run.started`、プラグインの他のイベントより後の `run.started` は契約違反（`event_correlation_invalid`）。`run.started.resumeRef` と `result.resumeRef` の値が違っても、違反にならない。
25. result の中身。次の 4 つに分けて確かめる。
    - 25a 正常な結果: `result` が `terminal` の直前に 1 回だけ届き、最終の文・止まった理由・続きの ID・run の使用量を持つ。
    - 25b `stop` と `terminal` の対応: `completed` → `completed`、`limit_reached` → `failed`、`cancelled` → `cancelled`、`failed` → `failed` を 4 つとも確かめる。`limit_reached` では `result` が届いた上で `terminal` が `failed` になり、`failure` は分類 `run`・code `limit_reached`。`result` を出さない `failed`・`cancelled` の終端は違反にならない。
    - 25c structured output: `outputFormat` を渡した依頼の `completed` では `structuredOutput` が `known: true` で届き、渡していない依頼では `known: false`。
    - 25d 違反と、`result` の無い終端: `outputFormat` を渡したのに `completed` の `structuredOutput` が `known: false`、`result` の無い `completed`、2 回目の `result`、`result` の後にプラグインが出した `terminal` 以外のイベント、`stop` と `terminal` の食い違い、`failure` の無い `failed`・`limit_reached` は契約違反（`result_invalid`）。runtime が失敗で終端する時（契約違反、起動前の不一致）は、`result` が無いまま `terminal`（failed）が届く。`result` の後に pending が残っている時、`expired` の解決が `result` と `terminal` の間に届き、違反にならない。
26. resumeRef での続き: 1 回目の `result` の `resumeRef` を次の `start` の `resumeRef` に渡すと、合成 fixture が前の依頼を引き継ぐ。渡さない `start` は引き継がない。設定の変更: `interrupt` の後、別の `modelId` と同じ `resumeRef` の新しい `start` で続きができる。「Kuroco は続きの ID を保存しない」「run の途中で設定を変える口は無い」は否定の主張なので、実行ではなく型・API の確認（ハンドルと依頼の型に、その口が無い事）で確かめる。
27. run の使用量と context usage の区別: `result.usage` は依頼全体の量、`context.usage` は今のコンテキストの量で、互いに転記されない。取得できない使用量は `known: false` で届き、0 で届かない。
28. CLI 相当の合成アダプタ: 前提になる (b) の道具（パッケージ化、適合性の検査の入口、子 process の起動・後始末の部品）は後続で、今は未実装。道具ができた時に受入へ入れる。行単位の JSON を標準出力へ書く合成 CLI（子 process）を、(b) の作者向けの口で `AgentPlugin` に包んでパッケージ化し、適合性の検査を通し、(a) から他の fixture と同じ consumer で使える。検証項目: CLI の出力が DI の形（`AgentPlugin` の契約のイベント）へ変換されている、ホストの consumer は CLI である事を知らない、`close` の後に子 process が残らない、`close` を 2 回呼んでも同じ結果になる、ホストは pid を受け取らない。`interrupt` だけでは子 process の終了を保証しない（6.12.3）。これは保証しない事の記述で、検証項目にしない（子 process について検証するのは、`close` の後に残らない事だけ）。

### 6.11 影響と後続作業の範囲
- この文書PRは仕様書だけを変える。実行コード、既存候補（`candidates/ddcb200…`）、下流は変えない。
- 後続で必要になる作業: `packages/contract` の v2 の型とスキーマ、manifest v2 の能力、`CONTRACT_VERSION` の更新、`StartRequest` の拡張と起動前の照合、`packages/runtime` の承認窓口の包み・要求の状態管理・`seq` の振り直し・`answerQuestion`、v1 プラグインの併存、`run.started`・`result` の型と検査、依頼の `options` の型と起動前の照合（6.12.2）、6.10 の受入、contract／runtime の候補の再発行。
- #1: v2 の実装と候補の再発行が残作業に加わる。v1 の候補の受入結果は変わらない。
- Bantou #82・#91: 受入済みの v1 候補はそのまま使える。v2 へ移る時は、Bantou のプラグインが 6.8・6.9 の変換を受け持ち、ホストが `hostContractVersions`・`interaction` の受け渡しと `answerQuestion` へ対応する作業が要る。
- この節は Bantou のコードの読み取りで書いた。実機の Claude・Codex・JAI での動作は確かめていない。

### 6.12 追補：依頼単位の run と、配布物 2 つの役割
この項は #14 の後続（Bantou #82）で、利用者の説明を受けて足した。6.1〜6.11 と食い違う所はこの項を正とし、6.2・6.5・6.6・6.7・6.10・6.11 の該当箇所は合わせて改めた。ただし、6.12.1 の分け方の例（tool call の例と、「作者が実装するのは 1 件ずつの最小の変換」という文）は除く。この例の形を採るかどうかは未決で（6.12.1 の「未決」）、6.1〜6.11 を上書きしない。この項を入れた時点の実装は、この項に合っていない（後続で合わせる）。

#### 6.12.1 配布物 2 つの役割
Kuroco の配布物は役割で 2 つに分かれる。基準は Claude Agent SDK の TypeScript SDK で、Kuroco はその層に当たる。違いは、内部の実装（エージェント）を DI で注入する点。Bantou 専用ではなく、他のホストでも使う。

| 配布物 | 役割 | 使う側 |
|---|---|---|
| (a) SDK（`packages/runtime`） | ホストが DI でエージェントを注入して使う面。ホストは Kuroco だけを知っていればよく、エージェントごとに分岐しない | ホスト |
| (b) エージェントを DI として成立させるフレームワーク（`packages/contract` と作者向けの道具） | エージェントの実装（例: CLI）の I/O を、Kuroco の DI の形（`AgentPlugin` の契約）へ変換してパッケージする。規約の整合性を担保する。SDK の形へ変換するのではない | エージェント DI（プラグイン）の作者 |

(b) に要る物と §3 との対応:

| 要る物 | 内容 | §3 との対応 |
|---|---|---|
| 変換を書くための作者向けの口 | `AgentPlugin.create(deps) → { probe, start }`、イベントの型、manifest の型。実装の I/O（CLI の標準入出力、個別 SDK のイベント）から契約のイベントへの変換を、この口だけを参照して書ける | §3 の 1 項目め（作者向け契約）。在る |
| パッケージ化 | ルート索引・manifest・entrypoint を持つ `.tar.gz` と、版一覧に載せる SHA-256 を作る手順または道具 | §3 の 2・3 項目めは形式だけを決めている。作る道具は無い（後続） |
| 適合性の検査 | 作ったプラグインを、ホスト無しで契約に照らして検査する（manifest、入口の export、イベントの型・順序・終端、能力の宣言との一致） | §1 の「適合性fixture」。作者が自分のプラグインへ当てる入口は無い（後続） |
| 子 process の起動・後始末の部品 | 子 process の起動、終了の待ち合わせ、残った process の終了。エージェント DI の `close` がこれを使う（6.12.3） | §3 に無い。無い（後続） |

DI の境界での線引き。エージェントの仕組みとして、どのエージェントにも要る共通の機能は Kuroco の役割とし、各エージェントの DI には固有の差分だけを持たせる。

| 機能 | 置き場所 |
|---|---|
| 配布物の取得・検証・版別の保管・ロード | Kuroco（runtime） |
| 起動前の照合（モデル、モード、option、能力、契約版、`interaction`） | Kuroco（runtime） |
| イベントの型・順序・相関・終端の検証、`seq` の振り直し | Kuroco（runtime） |
| 承認・質問の紐づけと状態（pending・失効）、`waiting_input` | Kuroco（runtime） |
| ライフサイクル（`starting → running → terminal → closed`、`interrupt`・`close` の冪等、終端 1 回） | Kuroco（runtime） |
| `run.started`・`result` の個数・順序・`terminal` との整合の検査 | Kuroco（runtime） |
| 契約の型・スキーマ、パッケージ化、適合性の検査 | Kuroco（(b) フレームワーク） |
| 実装の I/O と `AgentPlugin` の契約との変換（イベント、承認・回答の応答の形） | エージェント DI |
| 依頼の設定を実装の引数・設定へ渡す | エージェント DI |
| 続きの ID・最終の文・使用量・structured output を実装から取り出す。取得できない値を `known: false` にする | エージェント DI |
| 能力の宣言 | エージェント DI |
| 子 process の起動・後始末の部品（起動、終了の待ち合わせ、残った process の終了） | Kuroco（(b) フレームワーク。後続） |
| その部品を使って、自分の実装の子 process を起動し、`close` で後始末する | エージェント DI |
| 設定・セッション・続きの ID の管理、使うモデルの組の用意、承認の可否、画面と履歴、Kuroco の出した結果を自分の画面でどう出すかの接合 | ホスト |

分け方の例（道具の呼び出しを畳んで出す場合。口の名前は説明のための仮の物で、この項では名前と形を決めない）:

| 層 | 持つ物 | 例 |
|---|---|---|
| エージェント DI | 自分の生の出力 1 件を、Kuroco の決めた形へ変換する小さな口 | `getToolCallResult`: 自身の生の tool call を、この口の出力の形に合うように実装する |
| Kuroco | DI の口を中で呼び、組み合わせる・畳む・まとめる共通の機能 | `getListToolCallResult`: 中で `getToolCallResult` を複数回呼び、結果を畳んで渡す |
| ホスト | Kuroco の機能だけを使い、その結果を自分の画面でどう出すかを接合する | 畳んだ結果を受け取り、どう表示するかを決める。DI の口を直接呼ばない |

この例の形を採る場合、作者が実装するのは 1 件ずつの最小の変換で、共通化できる処理は Kuroco が 1 か所で持つ（採るかどうかは下の「未決」）。Kuroco が受け持つのは共通の機能を出す所までで、それをホストの画面でどう出すかを接合するのはホストの役目。

未決: この例の形（Kuroco が DI の口を呼ぶ）と、現行の契約（プラグインがイベントを流す形。§3、6.2）との関係は決めていない。上の線引きの表の「実装の I/O と `AgentPlugin` の契約との変換（イベント、承認・回答の応答の形）」は現行の契約で書いた行で、この例の「小さな口」とは未整理のまま並んでいる。どちらへ揃えるかは、利用者に確認してから決める。

Kuroco は、実行中の設定の切り替え（モデル、権限、作業ディレクトリなど）を持たない（責務の境界がぶれるため）。run に対する操作の口は、`interrupt`・`close`・`answerQuestion` と承認窓口だけ（`events` は出力の流れで、操作の口ではない）。

#### 6.12.2 ホストの呼び方：1 start = 1 回の依頼
基準は Claude Agent SDK の `query()`。`start` はセッション開始を含む 1 回の依頼で、ホストは依頼（ユーザーの発言）ごとに、その時点の設定と発言を渡して `start` を呼ぶ。

- 1 回の `start` が 1 回の依頼の run。run の中でターン（モデルの出力と道具の実行の 1 巡）は必要なだけ続き、終わりに依頼の結果（`result`）を返して終端する。
- 設定・セッション・続きの ID の管理はホスト。Kuroco は続きの ID を保存せず、前の依頼の設定を覚えない。続ける時は、ホストが `resumeRef` を渡す。
- 設定を変える時は、`interrupt` して新しい `start` を呼ぶ。Kuroco もプラグインも、run の途中でモデルなどの設定を自分で切り替えない。
- v2 の run は、`send` で次の依頼を受けない。manifest v2 のモードは `send` を持たず（6.7）、`send` が在る manifest v2 は検証で拒否する。v2 の run のハンドルは、型として `send` を持たない（run に対する操作の口は、6.12.1 のとおり `interrupt`・`close`・`answerQuestion` と承認窓口だけ）。§2 の「`send`（対応するモードのみ）」は、v1 のハンドルの記述として残る。`turn.ended` は依頼の中のターンの終わり、`idle` は同じ依頼の中の次のターンまでの状態で、次の依頼の入力待ちではない（6.2）。最終ターンの後の `idle` は、次のターンが続く事を意味しない。v1 のプラグインの `send` は v1 のまま。

依頼へ足す設定（6.7 の `StartRequestV2` へ足す。`modelId`・`resumeRef` は v1 の項目のまま）:

```ts
interface RunOptions {
  permissionMode?: string // モードの options.permissionModes に在る値
  cwd?: string
  mcpServers?: { [name: string]: JsonValue } // 中身はエージェント DI が実装へ渡す。Kuroco は解釈しない
  outputFormat?: { type: 'json_schema'; schema: JsonValue }
}
interface StartRequestV2 { /* 6.7 の項目に加えて */ options?: RunOptions }

// manifest v2 のモードへ足す宣言（6.7 の ModeCapabilityV2 へ足す）
interface RunOptionCapability { permissionModes: string[]; cwd: boolean; mcpServers: boolean; outputFormat: boolean; resume: boolean }
interface ModeCapabilityV2 { /* 6.7 の項目に加えて */ options: RunOptionCapability }
```

- runtime は、プラグインのコードを起動する前に依頼の設定とモードの `options` を照合する。宣言に無い設定（`permissionModes` に無い `permissionMode`、`false` の項目に当たる `cwd`・`mcpServers`・`outputFormat`、`resume: false` のモードへの `resumeRef`。ただし、`options` の宣言を持たない v1 のモードへの `resumeRef` は例外で、v1 の扱いのまま起動する〔6.7〕）は、`option_unsupported`（v1 の失敗の分類 `unsupported`）で起動前に失敗する（`start` は reject せず、`result` の無い failed 終端の run を返す）。黙って無視せず、別の値へ代替しない。
- `permissionMode` を渡さない依頼では、エージェント DI は実装の最も狭い既定で動かし、ホストが設定した許可を広げない（§2）。
- `mcpServers` の中身は Kuroco が解釈しない。渡された物より道具・接続先を広げない事は、エージェント DI の責任。
- v1 のプラグインへ `options` を渡した依頼は、起動前に `option_unsupported` で失敗する（v1 のモードは `options` の宣言を持たない）。`modelId`・`resumeRef` は v1 のまま。
- 同じ `resumeRef` で、前の run が閉じる前に新しい `start` を呼んだ時、Kuroco は検出も拒否もしない（続きの ID を保存・照合しないため）。前の run を `interrupt`・`close` してから呼ぶのはホストの責任で、同時に動かした時の結果はエージェントの実装による。

足すイベント（6.2 の v2 のイベントへ足す。どちらもプラグインが出す）:

```ts
// 開始時の続きの ID。プラグインの最初のイベントとして 1 回だけ出す
interface RunStartedEvent { type: 'run.started'; resumeRef: Known<string> }

// 依頼の結果。terminal の直前に 1 回だけ出す
interface RunUsage { inputTokens: Known<number>; outputTokens: Known<number>; turns: Known<number> }
interface ResultEvent {
  type: 'result'
  stop: 'completed' | 'limit_reached' | 'cancelled' | 'failed' // 止まった理由
  text: Known<string> // 最終の文
  usage: RunUsage // run（この依頼）の使用量。context.usage とは別
  structuredOutput: Known<JsonValue> // outputFormat を渡した依頼の結果
  resumeRef: Known<string> // 続きの ID
  failure?: Failure // stop が failed・limit_reached の時は必須、他では持たない。limit_reached の時は分類 run・code limit_reached
}
```

- `run.started`: プラグインの最初のイベントで、プラグインの出す `state`（`starting` を含む）より前に出す。2 回目、プラグインの他のイベントより後の物は契約違反（`event_correlation_invalid`）。
- `run.started.resumeRef` と `result.resumeRef` がどちらも `known: true` で値が違う時は、違反にしない。ホストは `result` の値を次の `start` に使う。`result` が無い時は `run.started` の値を使う。
- `result.stop` と `terminal` の対応は下の表。上限到達（`limit_reached`）は成功ではなくエラーの結果で、`result` は出し、`terminal` は `failed`。この時の `failure` は、v1 の既存の分類 `run`（実行中の失敗）で、code は `limit_reached`。新しい分類は足さない（6.6）。`completed` の `terminal` には `result` が必須。`result` の後にプラグインが出せるのは `terminal` だけ。2 回目の `result`、`result` の無い `completed`、`stop` と `terminal` の食い違いは契約違反（`result_invalid`。v1 の失敗の分類 `contract`）。
- `result` が必須なのは、`completed` の `terminal` と、上限到達（`limit_reached` の `result` と `failed` の `terminal` の組）だけ。それ以外の `failed`・`cancelled` の `terminal` では `result` は任意で、出す時は下の表の対応に従う。runtime が失敗で終端する時（契約違反、途中例外）は、`result` が無いまま `terminal`（failed）になる。ホストは、`completed` 以外で `result` の有無を前提にしない。
- 起動前の不一致（6.7 の表。`option_unsupported` を含む）の返し方は、v1 の規則に合わせる。`start` は reject せず、`result` の無い failed 終端の run を返す。プラグインのコードは起動せず、`run.started` も出ない。
- run の使用量（`result.usage`）は依頼全体の量。`context.usage`（6.2）は今のコンテキストの量で、別の物。互いに転記しない。
- `outputFormat` を渡さなかった依頼の `structuredOutput` は `known: false`。渡した依頼では、`stop` が `completed` の時に `known: true` が必須（`known: false` は `result_invalid`）。`completed` 以外では `known: false` でよい。6.1 の「出せない値は未対応／不明で表す」との関係: この必須は、モードが `options.outputFormat: true` を宣言して約束した値に限る。宣言していないモードへの `outputFormat` は起動前に `option_unsupported` になり、ここへは来ない。
- `result` の後に pending の承認・質問が残っている時、runtime は `result` をホストへ渡した後、残った要求を `expired` で解決するイベント（`approval.resolved`・`question.resolved`）を出し、その後に `terminal` を渡す。

| `result.stop` | `terminal` | `result.failure` |
|---|---|---|
| `completed` | `completed` | 持たない |
| `limit_reached` | `failed` | 必須（分類 `run`、code `limit_reached`） |
| `cancelled` | `cancelled` | 持たない |
| `failed` | `failed` | 必須 |

#### 6.12.3 子 process の後始末
エージェントの実装が子 process を使う時、起動・後始末の部品は (b) のフレームワークが提供する（後続。今は無い）。エージェント DI はその部品を使って起動し、run の `close` で終わらせる。ホストへ pid を渡す口は作らない。

- `interrupt` は依頼を止める合図で、子 process の終了を保証しない。`interrupt` だけで `close` していない run の子 process は残り得る。ホストは `interrupt` の後も `close` を呼ぶ。
- `close` は 2 回呼んでも同じ結果になる（冪等）。
- 協調しないコードの強制停止を保証しない点は §4 のまま。

#### 6.12.4 #14 との差と、後続への影響
- #14 の本文の「対話runではターン終了後に次の入力を受け付ける」は採らない。次の入力は新しい `start` で渡す。
- 後続の実装で合わせる物: `run.started`・`result` の型と検査、`options` の型と起動前の照合（`option_unsupported`）、manifest v2 のモードからの `send` の除去と、v2 の run のハンドルの型からの `send` の除去、`limit_reached` の `terminal`（failed）、(b) の子 process の起動・後始末の部品、`result_invalid`、(b) のパッケージ化と適合性の検査の入口、6.10 のケース 22〜28。6.10 のケース 1〜21 のうち、`turn.ended` の後に次の入力を受ける前提の物は無い。
- 未決: Kuroco が DI の口を呼ぶ形（6.12.1 の例）へ現行の契約を改めるかどうか。利用者に確認してから決める。決まった時は、6.12.1 の (b) の役割の行、「変換を書くための作者向けの口」の行、線引きの表の「実装の I/O と `AgentPlugin` の契約との変換」の行を、決まった形へ揃える。
- この項は文書だけの変更で、実装と候補は変えていない。
