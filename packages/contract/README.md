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

## 仕様が名前・値を定めていない箇所（本実装での選択）
スキーマ確定後の変更は、親 Issue #1 へ影響を記録すること。
- ターゲットの値域: os=linux|darwin|win32, cpu=x64|arm64, libc=glibc|musl, runtime=node|bun
- capabilities = `{ modes: [{id, send}], resume }`、設定の型 = string|number|boolean
- 失敗分類: unsupported / fetch / integrity / contract / load / start / run / aborted
- イベント: output / approval / terminal（`seq` は run 内 0 起点の連番）
- ルート索引ファイル名・版一覧のフィールド名（`versions[].{version,target,archive,sha256,pluginIds}`）
- entrypoint は `.js`/`.mjs` のみ（Node が型解釈を誤らないため、fixture は `.mjs`）
- パスは `[A-Za-z0-9._/-]` のみ許可（%・?・#・空白・制御文字・`:`・`\` を拒否）。basename が拡張子だけのものも拒否
- settings キーは `[A-Za-z][A-Za-z0-9_]{0,63}`（`__proto__` を拒否）
- models は既定が 0 件でも可、2 件以上は不可（仕様に明記なし。要確認）
- ホスト公開APIの型（`src/host.ts`）: `PreparedInfo = { source, version, target, sha256, plugins: PluginInfo[] }`、`PluginInfo = { pluginId, version, contractVersion, capabilities, targets, models, settings }`、`listModels` は `ModelInfo[]`（= `{ id, displayName, default? }`）。取得元は `{ versionListUrl }`。型付き設定は `start` の依頼（`StartRequest.settings`）で渡す
