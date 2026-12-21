# 受入（#5）

`npm run acceptance` で実行する。build の後に `acceptance/run.mjs` が次を行う。

1. `npm pack` で `@kuroco/contract` と `@kuroco/runtime` の候補アーカイブ（tgz）を `artifacts/` に作る
2. repo の外（OS の一時ディレクトリ）にホストを置き、候補アーカイブだけを offline で入れる。repo のソースは参照しない
3. 127.0.0.1 の試験用 HTTPS から合成パックを取得する。ストアも repo の外に置く
4. 同じ `acceptance/host.mjs` を、Node と、`bun build --compile` で作った Bun 単体実行ファイルの両方で実行する。単体実行ファイルは `node_modules` の無い場所で動かす
5. 結果を `artifacts/acceptance-result.json` に書く（`artifacts/` は git 管理外）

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

## プラグインに課す口
- 入口の既定 export は `AgentPlugin`: `create(deps)` → `{ probe, start }`
- `start` が返す run は `events` / `send?` / `interrupt` / `close` を持つ。終端イベントはちょうど 1 回、`seq` は 0 起点の連番
- `deps` で渡るのは `log` と `requestApproval` だけ
- manifest: モデルは 1 件以上で `default: true` がちょうど 1 件、モードの id は自由な文字列で `start` は完全一致だけを受ける、設定の `values` は任意、対象は os・cpu（必要なら libc・runtime）
- 型だけでは受け入れず、runtime が export・生成インスタンス・run ハンドル・イベント・契約版を実行時に検査する

詳しくは `packages/contract/README.md` と `packages/runtime/README.md`。
