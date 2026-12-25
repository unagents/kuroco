# @kuroco/runtime

Kuroco v1 の runtime（docs/specification.md §2〜§4）。取得・検証・版別ストア・実行時の契約検証・ESM ローダー・DI・ライフサイクル。依存は `@kuroco/contract` と Node 組み込みモジュールだけ。

```ts
import { kuroco } from '@kuroco/runtime' // 公開入口の実行時 export は kuroco だけ。使い方は下の「利用側 SDK」
```

## 構成
- `src/index.ts` 公開入口。`kuroco` と型だけを列挙する
- `src/legacy.ts` 旧 API の `createKuroco`（inspectSource / preparePlugin / listModels / createAgent）。公開入口からは export しない。repo 内の試験と旧受入（`acceptance/host.mjs`）だけが使う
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
- ストアの配置は `<dir>/packs/<版>/<os+cpu+libc+runtime>/<sha256>/`、作業用は `<dir>/tmp/`。既に在る置き場は再取得せず、索引と manifest を検証し直して使う。検証に失敗した置き場（破損）は退けて取得し直し、置き換える。置き換える直前に置き場を検証し直し、別の準備（別プロセスを含む）が先に正常な物へ置き換えていたら、退けずにそれを使う。crash で残った古い `tmp/stage-*`・`tmp/trash-*` は準備時に消す
- `expectedDigest` が版一覧のダイジェストと違えば、取得せずに整合性失敗にする
- `preparePlugin`・`listModels`・`createAgent` は `target` をホストが指定した値のまま使い、実行中のプロセスとは照合しない（他対象の成果物も準備・照会できる）
- `agent.start` は準備済みの `target` を実行中のプロセスと照合する。os・cpu は一致、libc・runtime は対象が指定した時だけ一致を求め、合わなければコードを読まずに `unsupported/target_mismatch` の終端を返す。実行中のプロセスの対象は `detectHostTarget()` で得られる（libc は linux だけで調べ、判定できなければ libc を要求する対象は未対応）
- tar は通常ファイルとディレクトリだけ受け付ける（リンクと、長い名前 `L` 以外の GNU 拡張ヘッダーは拒否）。GNU の長い名前（`L`。GNU tar の既定形式で 100 字を超えるパスに出る）は受け入れる: 中身（NUL 終端）を次の entry の名前にして、同じ検査をかける。pax の `path` と重なった時は pax を優先する。`L` の後に entry が無い物、`L` が連続する物、空の物、NUL の後ろにバイトがある物、UTF-8 でない物は `integrity/tar_longname` で拒否する。`L` も件数・展開サイズの制限に数える。長いリンク名（`K`）は拒否のまま。`prefix` 欄は magic が POSIX ustar（`ustar` + NUL）の時だけ読む。大文字小文字だけが違うパスも重複として拒否。権限ビットは使わない。パス先頭の `./` と `./` 自体の entry は正規化して受け入れる（`..`・絶対パス・リンク・重複の拒否は変わらない）。pax 拡張ヘッダーは受け入れる（macOS の bsdtar の既定や、長いパスで出る）: file ごとの `x` ヘッダーの `path`・`linkpath`・`size` を適用し、適用後の値に同じ検査をかける（`linkpath` が付いた entry はリンクとして拒否）。ほかの key（拡張属性・mtime など）は無視する。全体の `g` ヘッダーは `path`・`linkpath`・`size` を含む時だけ拒否する。長さが合わないレコード、UTF-8 でない key、UTF-8 でない `path`・`linkpath`・`size` の値は `integrity/tar_pax` で拒否する（無視する key の値は検査しない。bsdtar は拡張属性を生のバイト列で書く）。pax ヘッダーも件数・展開サイズの制限に数える
- `agent.start` の開始失敗（未対応・契約不一致・ロード失敗・起動失敗）は reject せず、`failed` の終端1件を持つハンドルで返す。reject するのは `requestId` が不正な時だけ。同じ agent で実行中の `requestId` と重なる `start` も reject せず、`failed`（`unsupported/duplicate_request_id`）の終端1件を持つハンドルで返し、実行中の run には触れない。run が終われば同じ id をまた使える
- `probe` は `start` のたびに呼ぶ。`available: false` は `unsupported/unavailable`
- プラグインの `seq` は 0 起点の連番である事を検査し、ずれは契約不一致にする
- 開始の途中（import・probe・プラグインの `start`）で `signal` が中断された時は、起動失敗ではなく `cancelled` の終端にする
- interrupt の後でも、`cancelled` になるのはプラグインが `cancelled` 終端を出した時だけ。途中の例外や終端なしの終了は、interrupt の後でも `failed` にする。close した run は `cancelled` で終端する
- `requestApproval` は、プラグインが渡した `requestId` がその agent で実行中の物でなければ、ホストへ問い合わせずに `contract/approval_request_id` で断る。保留中の承認要求は、その run の interrupt・close・終端で取り消す
- `send` は、manifest のモードが `send: true` で、かつプラグインのハンドルが `send` を持つ時だけ公開する
- `hostDeps` は `log` と `requestApproval` だけをプラグインへ渡す
- 契約版（`contractVersion`）の照合は `start` 時に行う（準備時は `info.contractVersion` に載せるだけ）
- 同時の `preparePlugin` は `[版一覧 URL, 版, 対象]` で合流し、取得は 1 回。`expectedDigest` は合流のキーに入れず、呼び出しごとに照合する

## 失敗の分類（取得と準備）
- 取得したバイト数の制限は `fetch`: 版一覧（`version_list_too_large`）、圧縮アーカイブ（`archive_too_large`）
- 展開後の中身の制限は `integrity`: 展開サイズ（`extracted_too_large`）、件数（`too_many_entries`）
- ダイジェストの不一致は `integrity`（`sha256_mismatch`・`digest_mismatch`）
- ストアへの書き込み失敗は `fetch`（`store_write_failed`）

## 仕様どおりで、変えない点
- 準備の対象は完全一致（§2）。`preparePlugin` の `target` は `inspectSource` が返した行の `target` をそのまま渡す物で、`start` 側の対象の照合（省略した項目は不問）とは役目が違う
- 版一覧 URL のクエリは `info` に載る。資格情報は URL に入れず、`resolveSourceAccess` のヘッダーで渡す
- 取得のタイムアウトは持たない。止めるのは呼び出し側の `signal`
- 中断は強制停止ではない（§4）。`signal` の中断や interrupt を無視するプラグイン（import・`probe`・`start` が返らない物）では、`agent.start` は待ち続ける。runtime はプラグインの処理を打ち切らない
- 承認要求の `requestId` の検証は「同じ agent で実行中の `requestId` の集合」に対して行う。`create(deps)` の依存は agent 単位で、run ごとには分かれない。同じ agent の別 run の id を渡す取り違えは runtime では防がず、プラグイン側の責任（§4「DI はサンドボックスではない」）。別の agent の id、実行中でない id は断る

## 利用側 SDK（static な入口 `kuroco`）
`src/sdk.ts`。`@kuroco/runtime` の公開入口で、インスタンス化はできない。旧 API の `createKuroco`（v1/v2、`src/legacy.ts`）とは別の I/F で、配布アセットの登録と、登録済み agent の生成を受け持つ。

```ts
import { kuroco } from '@kuroco/runtime'

kuroco.configure('/abs/path/to/project') // 省くと起動時の作業 dir。配置先は <baseDir>/.kuroco
await kuroco.loadAgent('https://example.com/agent-a-darwin-arm64.tar.gz', { sha256 })

kuroco.listAgents()            // ['agent-a']
kuroco.agents['agent-a']       // { models: [{ key, value, contextWindow? }], defaultModel }
const agent = await kuroco.createAgent('agent-a', { cwd })
const model = agent['Model A']()
for await (const m of model.query({ prompt: 'hello' })) { /* kind で分岐 */ }
await model.abort()
```

- 配置は `<baseDir>/.kuroco/agents.json`（管理用 manifest）と `<baseDir>/.kuroco/agents/<sha256>/`。`baseDir` は親 dir の絶対 path で、`.kuroco` は SDK が付ける。未指定なら起動時（module の読み込み時）の作業 dir。`configure(baseDir)`、または `loadAgent`・`removeAgent` の `baseDir` で変えられる。以下では `<baseDir>/.kuroco/agents.json` を `manifestPath`、`<baseDir>/.kuroco/agents` を `agentsDir` と書く（どちらも option の名前ではない）
- 取得は匿名（認証ヘッダー・CA を付けない）で、`loadAgent` に渡した URL から決まる範囲だけを許す。渡した URL そのもの、GitHub の repo URL の時はその repo の `releases/latest` の API・`releases/download/` で始まる asset の URL・GitHub の asset 配信 host（`objects.githubusercontent.com`・`release-assets.githubusercontent.com`）。それ以外（別の URL への redirect を含む）は拒否する。利用側が取得許可を差し替える入口は無い。GitHub 以外の repo URL は未対応（アーカイブ URL を直接渡す）
- `loadAgent` は取得・sha256 の検証・展開・配置の後に、管理用 manifest へ agent 名で merge する。plugin の code は読まない。`listAgents`・`agents` も読まない
- 動的 import と options の束縛は `createAgent` の時に行う。モデルは manifest の key の名前の export で解決する（value の名前へは落とさない）
- `createAgent` は import の前に毎回、台帳の entry が `agentsDir/<sha256>/` の下に在る通常 file で、途中に link が無い事を確かめる。外れていれば `load/entry_untrusted`。import の直後にも同じ検査を行うが、これは検出で、防止ではない（下の「信頼の境界と、実行前の検証の限界」）
- 台帳の更新は `<manifestPath>.lock`（排他作成の file、中身は所有者の token）で直列にする。待ちは 10 秒で、越えたら `fetch/registry_locked` で失敗する（20ms 間隔で試し、10 秒を越えた後の最初の試行で失敗するので、実際の待ちは 10 秒より少し長い）。古さを理由に他者の lock を奪わない。解放は、自分が排他作成した file（同じ inode）の時だけ行う。落ちたプロセスの lock が残った時は、所有者（token の先頭の pid）が終了している事を確かめてから、エラーの文面に出る path を手で消す（動いている所有者の lock を消すと登録を失い得る）

### 信頼の境界と、実行前の検証の限界
- 信頼の前提: `agentsDir`・`manifestPath` と、その上位の dir へ書き込める主体は、全て信頼済みとして扱う。そこへ書ける主体は、入口や同梱 file の中身、台帳の entry を書き換えて、`createAgent` を呼ぶプロセスの権限で任意の code を実行させられる。SDK はこれを防がない
- 所有者・権限: SDK は配置先・台帳・lock の所有者と権限を検査せず、変更もしない。`mkdir` で作る dir（`manifestPath` の上位、`agentsDir` とその下の作業用 dir、アーカイブの中の下位 dir）は呼び出したプロセスの umask に従う。配置先の `agentsDir/<sha256>/` 自体は `mkdtemp` で作った dir を rename した物で、mode は `0o700` から umask の分を落とした物になる（umask が所有者の bit を落とさなければ `0o700`。macOS の Node・Bun で umask 022 の時に実測。Windows は未確認）。台帳・lock・展開した file は mode `0o644` を指定して作る（umask でさらに絞られる）。他の利用者が書けない場所を `baseDir` に選び、その権限を保つのは利用側の責任。他の利用者が書ける dir の下には置かない
- 実行前に行う検証: (1) `loadAgent` の時に、取得したアーカイブの実バイトの SHA-256 を照合する。(2) 展開の時に tar の entry を検査する（通常 file と dir だけ。link は拒否。件数・サイズの上限）。(3) `createAgent` の import の前に、台帳の entry が `agentsDir/<sha256>/` の下の通常 file で、途中に link が無い事を確かめる
- 行わない検証: `createAgent` の時に、配置済みの file を再 hash しない。配置後の中身の書き換えは検出しない。dir 名の `<sha256>` はアーカイブの digest で、配置後の中身との一致を示さない
- import の後の再検査は検出で、防止ではない: 検査から import までの間に入口が差し替えられた場合、差し替えられた code の最上位は import の時点で既に実行されている。再検査は、その時点で link・逸脱が残っていれば `load/entry_untrusted` で失敗にして生成関数を返さないだけで、実行済みの副作用は取り消さない。再検査の時点で元へ戻されていた差し替えは検出できない
- plugin の code は隔離しない。`createAgent` を呼んだプロセスの中で、同じ権限で動く。digest の照合が示すのは「指定した digest のアーカイブである」事だけで、中身の安全ではない。digest と取得元の URL を決める利用側が、信頼できる配布物を選ぶ

### 配布アセットの作り方（pack）
1. plugin を build し、入口（例 `agent.mjs`）と依存 file を 1 つの dir に揃える。配置先（`agentsDir/<sha256>/`）には `node_modules` が無いので、裸の指定（`'@kuroco/contract'`）の import は `createAgent` で `load/import_failed` になる。`@kuroco/contract` の build 済みの `dist/` と `package.json` を同じ dir（例 `vendor/contract/`）へ置き、入口からは相対 path（`./vendor/contract/dist/src/index.js`）で import する
2. その dir の根に `manifest.json` を置く
   ```json
   { "version": "1.0.0", "agents": { "agent-a": { "entry": "./agent.mjs", "models": [{ "key": "Model A", "value": "model_a" }], "defaultModel": "Model A" } } }
   ```
   1 アセットに複数の agent を入れられる。key は一意、value は重複してよい、`defaultModel` は key
3. `COPYFILE_DISABLE=1 tar -czf agent-a-darwin-arm64.tar.gz -C <dir> manifest.json agent.mjs vendor`（同梱した dir も入れる。通常 file と dir だけ。link は拒否される）
4. `shasum -a 256 agent-a-darwin-arm64.tar.gz` の値を控える。tar.gz は同じ中身でも作り直すと digest が変わるので、配布する file そのものから取る
5. アーカイブの URL を直接渡す時は `loadAgent(url, { sha256 })`（sha256 は必須）。repo の URL を渡す時は、現在のリリースから名前に `<process.platform>-<process.arch>` を含むアーカイブを 1 つ選ぶ。決まらない時は `asset` で名前を指定する

試験は `test/sdk.ts`（`npm run test:node` / `npm run test:bun`）。acceptance（`npm run acceptance`）は v1/v2 の runtime が対象で、この SDK は対象に入っていない。
