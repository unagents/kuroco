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