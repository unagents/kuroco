# 受入（#5）

`npm run acceptance` で実行する。build の後に `acceptance/run.mjs` が次を行う。

1. `npm pack` で `@kuroco/contract` と `@kuroco/runtime` の候補アーカイブ（tgz）を `artifacts/` に作る
2. repo の外（OS の一時ディレクトリ）にホストを置き、候補アーカイブだけを offline で入れる。repo のソースは参照しない
3. 127.0.0.1 の試験用 HTTPS から合成パックを取得する。ストアも repo の外に置く
4. 同じ `acceptance/host.mjs` を、Node と、`bun build --compile` で作った Bun 単体実行ファイルの両方で実行する。単体実行ファイルは `node_modules` の無い場所で動かす
5. 新しい公開 I/F（`kuroco`）の独立受入として、`acceptance/host-public.mjs` を同じ 2 通り（結果の label は `public-node`・`public-bun-standalone`）で実行する。こちらは正規入口（`@kuroco/runtime`・`@kuroco/contract`）だけを import する。4 の `host.mjs` は旧 API（`createKuroco`）の互換の証拠で、install 先の `./node_modules/@kuroco/runtime/dist/src/legacy.js` を file path で直接 import する（`@kuroco/runtime` の `exports` は root だけなので、package subpath では import できない。この path は利用側・plugin 作者の入口ではない）
6. 結果を `artifacts/acceptance-result.json` に書く（`artifacts/` は git 管理外）

実秘密・実 API・実アカウントは使わない。

## 結果ファイルに入るもの
- `sourceSha`、`workingTreeDirty`: 受入を実行した commit と、作業ツリーに未 commit の変更があったか
- `versions`: contract / runtime の版
- `archives`: 候補アーカイブの名前・SHA-256・バイト数
- `environment`: os・cpu・Node の版・Bun の版
- `bunStandalone`: 単体実行ファイルのバイト数・SHA-256
- `runs`: Node と Bun 単体実行ファイルそれぞれの検査の合否、取得したアーカイブ、記録のみの実測（`records`）

## 確認済みの実行環境
- darwin / arm64、Node 24.16.0、Bun 1.3.13（単体実行ファイル）
- linux / x64（glibc、GitHub Actions の `ubuntu-24.04`）、Node 24.16.0、Bun 1.3.13（単体実行ファイル）: `.github/workflows/linux-acceptance.yml` が `feat/v1-linux-acceptance` と `main` への push、および手動実行（`workflow_dispatch`）で typecheck・`test:node`・`test:bun`・`npm run acceptance` を実行し、`acceptance/ci-report.mjs` が結果ファイルの source・環境・合否・repo の外で動いた事を検査する。実行 URL と結果は Issue #9 に記録する
- Windows、ARM の Linux、musl の Linux では受入を実行していない

## 合成パックの対象
対象は受入を実行する host の `process.platform` / `process.arch` で、`runtime` は指定しない。Node と Bun 単体実行ファイルの両方で `start` できる形にしてある。
host と異なる対象（os だけを変えた合成パック）の成果物は準備・照会・`createAgent` ができ、`start` はコードを読まずに `unsupported/target_mismatch` の終端になる。受入の検査に入れてある（`packages/runtime` の試験でも確認）。

## ロードの仕方と、パックに求める自己完結
runtime は、検証済みパックの固定入口（manifest の `entrypoint`）を `file:` URL で動的 import する。パッケージマネージャは起動せず、依存の取得もしない。準備（`preparePlugin`）・照会（`listModels`）・`createAgent` ではコードを読まず、最初の `start` で初めて import する。

受入では次の 6 形を確かめる。どの形の入口にもロード検知のマーカー（入口の本体が評価されるたびに `globalThis.__kurocoLoads` へ id を足す）を入れ、準備と `createAgent` では 0 回、完了する形では `start` で 1 回だけ評価される事を合否にしている。

| 形 | 内容 | 扱い | Node 24.16.0 | Bun 1.3.13 単体 |
|---|---|---|---|---|
| a | `bun build` で依存を入口へ bundle | 合否 | 完了 | 完了 |
| b | パック内 `node_modules` のファイルを相対パスで import | 合否 | 完了 | 完了 |
| c-missing | どこにも無いパッケージへの bare import | 合否 | `load/import_failed` の `failed` 終端 | `load/import_failed` の `failed` 終端 |
| c-inpack | パック内 `node_modules` への bare import（依存の直下に `index.mjs`） | 記録のみ | 解決されて完了 | 解決されて完了 |
| c-inpack-exportsonly | 同上。依存は `exports` だけが `dist/index.js` を指す | 記録のみ | 解決されて完了 | `load/import_failed` |
| c-inpack-mainonly | 同上。依存は `main` だけが `dist/index.js` を指す | 記録のみ | 解決されて完了 | `load/import_failed` |

c-inpack 3 形の依存（どれも `"type": "module"`、置き場は `plugins/shape/node_modules/<名前>/`）:

| 形 | `package.json` | ファイル |
|---|---|---|
| c-inpack | `"main": "index.mjs"`, `"exports": "./index.mjs"` | `index.mjs` |
| c-inpack-exportsonly | `"exports": { ".": "./dist/index.js" }`（`main` なし） | `dist/index.js` |
| c-inpack-mainonly | `"main": "./dist/index.js"`（`exports` なし） | `dist/index.js` |

ホストの単体実行ファイルは `bun build --compile host.mjs --outfile <bin>` で作る（ほかのオプションは付けない）。a の bundle は `bun build entry.mjs --target=node --format=esm --outfile=bundled.mjs`。

- c-missing は例外を投げず、型付きのロード失敗として終端 1 件で返る。その後も host プロセスは他のパックを実行できる
- c-inpack は上の環境では解決されたが、合否にしていない。exports だけ・main だけの形は Bun 単体実行ファイルでは解決されなかった（`Cannot find package`）。作者向けの条件は a か b の形で、bare import は `node:` 組み込みだけにする（`packages/contract/README.md`「プラグイン作者向けの条件」）
- native addon はパック内に置き、相対パスで読む。受入に native addon を含む合成パックは無く、この形は未検証

## 版の同時利用
同じプロセスで v1.0.0 と v2.0.0 を準備し、v1 の依頼が実行中（`waiting` を出して待っている）のまま、別の依頼で v2 の `synthetic-alpha`・`synthetic-beta` と v1 の別依頼を完了できる事を合否にしている。その間に再ロードも置き換えも起きず、実行中だった v1 の依頼は自分の `cancelled` 終端 1 件で終わる。
さらに、v2 の待機中の依頼を生かしたまま v1 の依頼を interrupt しても v2 の依頼が待機を続け、v2 の別依頼も完了できる事、v1 と v2 で同じ `requestId` を同時に使ってもイベントが混ざらない事を合否にしている。
待機中の同じ `requestId` を v1 と v2 で同時に使い、v1 だけを interrupt しても v2 の依頼が待機を続け、その後 v2 の依頼も自分の `cancelled` 終端 1 件で終わる事も合否にしている。

「まだ待機中」は、既定 500 ms（`KUROCO_ACCEPT_PENDING_WINDOW_MS`）の間に依頼が終わらない事で確かめる。この長さの根拠は実測で、interrupt してからその依頼の `cancelled` 終端が届くまでは darwin / arm64 の Node 24.16.0 と Bun 1.3.13 単体のどちらでも 0 ms だった（結果ファイルの該当の検査の `interruptToTerminalMs`）。別の版の依頼が巻き込まれるなら同じ経路で終端が届くので、500 ms あれば遅れて届く場合も拾える。これより遅く巻き込まれる場合は、その依頼を後で interrupt した時の検査（自分の終端 1 件、出力は `waiting` だけ）で拾う。

## 時限と出力先
- ホスト（`host.mjs`）の `start`・イベントの読み切り・interrupt・close には時限（既定 10 秒、`KUROCO_ACCEPT_HOST_STEP_TIMEOUT_MS`）があり、終わらない時は hang せずに検査の不合格になる。版の同時利用の手順がどれか 1 つでも時限を超えるか例外になると、`concurrent versions: every step settled within the time limit` が不合格になる
- `run.mjs` が起動する子プロセスにも時限がある。既定は各手順 300 秒（`KUROCO_ACCEPT_STEP_TIMEOUT_MS`）、ホストの実行 180 秒（`KUROCO_ACCEPT_HOST_TIMEOUT_MS`）。超えた時は子孫のプロセスごと止めて失敗にし、結果ファイルの `runs[].timedOut` が `true` になる
- 時限の環境変数（上の 3 つと `KUROCO_ACCEPT_QUIET_MS`・`KUROCO_ACCEPT_PENDING_WINDOW_MS`、変異確認の `KUROCO_MUTATION_RUN_TIMEOUT_MS`）は、1 以上 2147483647 以下の 10 進の整数（数字だけ）で指定する。空文字・数でない値・小数・符号つき・`0x10`・`1e3`・0・2147483647 を超える値を指定すると、実行を始めずに失敗で終わる
- `run.mjs` は失敗・時限切れ・SIGINT・SIGTERM・SIGHUP で終わる時も、動いている子孫のプロセスを止め、repo の外の作業場所を消す
- 出力先は環境変数 `KUROCO_ACCEPT_ART` で変えられる。相対パスは実行時の cwd から絶対パスに解決する。指定した場所では、残っている `*.tgz` と `acceptance-result.json` だけを先に消し、ほかの file は消さない（既定の `artifacts/` は丸ごと作り直す）。消すのは通常の file だけで、`*.tgz` という名前のディレクトリは消さず、候補にも数えない。指定した場所がディレクトリでない時と、`acceptance-result.json` が通常の file でない時は失敗で終わる

## 既知の限界
- 子孫のプロセスは、プロセスグループへの signal で止めている。孫が `setsid` などで別の session（別のプロセスグループ）へ抜けると、時限切れや中断の時にも止まらずに残る。受入が起動する `npm pack`・`npm install`・`bun build`・自前のホストは別の session へ抜けない。`run.mjs` 自体は、この場合も hang せずに失敗で戻る
- 変異確認（`mutation.mjs`）は、止める時に受入（`run.mjs`）へ SIGTERM を送って受入自身に子孫を止めさせ、猶予 5 秒内に終わらなければ受入のプロセスグループだけを SIGKILL する。`run.mjs` の子は別のプロセスグループで動くので、`run.mjs` が猶予内に signal を処理できなかった時は、その子が残り得る

## 変異確認
`npm run acceptance:mutation`（build の後に `acceptance/mutation.mjs`）は、build 済みの runtime の準備（`preparePlugin`）・照会（`listModels`）・`createAgent` にプラグイン入口の import を 1 か所ずつ差し込み、受入が Node と Bun 単体実行ファイルの両方で該当の検査（no plugin code）で落ちる事を確かめる。先に変異なしで通る事も確かめる。build 出力（`packages/runtime/dist`）は読むだけで書き換えない。差し込んだ file（既定は旧 API の実装が在る `legacy.js`）は一時ディレクトリに作り、受入が repo の外へ入れた runtime の写し（一時ディレクトリの `node_modules/@kuroco/runtime`）だけを環境変数 `KUROCO_ACCEPT_RUNTIME_INDEX` で差し替える。候補アーカイブ（tgz）は変異の無い build 出力から作られ、変異なしの時と SHA-256 が同じ事、受入が写しをその中身で差し替えたという記録（結果ファイルの `runtimeIndexOverride`）も検査する。この記録は「差し替えた」事までで、ホストがその写しを読んだ事は、該当の検査が落ちる事で確かめる。受入の出力先（`KUROCO_ACCEPT_ART`）と、受入が使う一時ディレクトリ（`TMPDIR`）は、この確認の一時ディレクトリの中にし、`artifacts/` は書き換えない。受入は別のプロセスグループで動かし、時限切れ（既定 600 秒、`KUROCO_MUTATION_RUN_TIMEOUT_MS`）・SIGINT・SIGTERM・SIGHUP の時は子孫ごと止める。一時ディレクトリは終わりにも中断の時にも消し、実際に存在しない事を確かめる。
`listModels` と `createAgent` は同期なので、受入のホストはその検査の前に、ロードの記録が増えるまで上限つき（既定 2 秒、`KUROCO_ACCEPT_QUIET_MS`）で見張り、非同期に始まった import も検知する。

結果（darwin / arm64、Node 24.16.0、Bun 1.3.13 単体実行ファイル）。変異なしでは Node・Bun 単体とも 42/42。

| 差し込んだ場所 | 落ちる事を求める検査 | Node で落ちた項目 | Bun 単体で落ちた項目 |
|---|---|---|---|
| `preparePlugin` | `preparePlugin: 2 versions prepared, digests match, no plugin code` | 12 / 42 | 10 / 42 |
| `listModels` | `listModels: per-version models from manifest, no plugin code` | 6 / 42 | 6 / 42 |
| `createAgent` | `createAgent: no plugin code` | 5 / 42 | 5 / 42 |

3 件とも受入は exit 1 になり、求めた検査は Node と Bun 単体の両方で不合格になった。

## プラグインに課す口
- 入口の既定 export は `AgentPlugin`: `create(deps)` → `{ probe, start }`
- `start` が返す run は `events` / `send?` / `interrupt` / `close` を持つ。終端イベントはちょうど 1 回、`seq` は 0 起点の連番
- `deps` で渡るのは `log` と `requestApproval` だけ
- manifest: モデルは 1 件以上で `default: true` がちょうど 1 件、モードの id は自由な文字列で `start` は完全一致だけを受ける、設定の `values` は任意、対象は os・cpu（必要なら libc・runtime）
- 型だけでは受け入れず、runtime が export・生成インスタンス・run ハンドル・イベント・契約版を実行時に検査する

詳しくは `packages/contract/README.md` と `packages/runtime/README.md`。
