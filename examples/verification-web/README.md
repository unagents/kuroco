# verification-web（Kuroco #21 の独立検証 Web 環境）

配布物の候補をローカルで取得・検証・ロードし、ブラウザからチャットで動かして確かめるための最小の環境。
Kuroco 本体（`packages/`）は変更しない。接合（LoadAgent と `createKuroco` の外形）はこのディレクトリの中に閉じている。

## 構成

| ファイル | 役割 |
| --- | --- |
| `src/load-agent.mjs` | LoadAgent。`load(repo)` → `listAgents()` → `getAgent(name)` → `listModels()` / `getModel(name)`。版一覧の検証・https 取得・gunzip・tar 展開は既存の `packages/contract`・`packages/runtime` を使う |
| `src/kuroco.mjs` | `createKuroco({ model, ...options })` → `{ query, abort }` と、開いたままの入力ストリーム |
| `src/server.mjs` | 検証用 Web サーバー（依存なし、`node:http`）。既定は `127.0.0.1` だけで待ち受ける |
| `public/index.html`、`public/app.js` | 画面 |
| `scripts/pack-candidate.mjs` | ビルド済みの候補を、版一覧 + tar.gz の形にローカルで梱包する |
| `scripts/e2e-mock.mjs` | 画面が呼ぶのと同じ `/api` を叩く一巡 |
| `scripts/e2e-ui.mjs` | 実ブラウザでの画面操作の一巡（Playwright） |
| `test/fixtures/fake-cli.mjs` | 模擬 CLI |

配布物の manifest は `{ agent, entry, models, defaultModel }`。モデルの取得は `(await import(agentFileURL))[modelName]()` だけで、default export やエージェント別の分岐は使わない。

## 前提

- Node.js。
- `packages/contract` と `packages/runtime` がビルド済み（`dist/` を import する）。
- 設定・梱包物・展開物・ログは `.local/`（git 管理外）に置く。非公開の候補の中身や取得元を repo に入れない。

## 使い方

1. 候補を梱包する（候補側で先にビルドしておく）。

   ```sh
   node scripts/pack-candidate.mjs --dir <候補のディレクトリ> --out .local/candidates
   ```

   `<out>/<agent>/` に `versions.json`、`<agent>-<version>.tar.gz`、`source.json`（ビルド元の commit）ができる。

2. 設定 `.local/config.json` を書く。

   ```json
   {
     "sources": [
       { "id": "example", "label": "候補の表示名", "versionListUrl": "candidates/<agent>/versions.json" }
     ],
     "agentOptions": {
       "<agent>": { "options": {}, "envInherit": [] }
     }
   }
   ```

   - `versionListUrl`: 設定ファイルからの相対パス、`file:`、`https:` のいずれか。`https:` は設定に書いた取得元の origin だけ許可する。
   - `localNodeModules`（任意）: 入口が bundle に含めていない依存を解決させる `node_modules`。ローカル検証専用。
   - `hideUrl`（任意）: `true` で取得元の URL と失敗の詳細を画面へ出さない（詳細はサーバーのログ）。
   - `agentOptions.<agent>.options`: `createKuroco` へ足す値。`envInherit`: サーバーの環境変数のうち、実行へ渡す名前。
   - `allowedHosts`（任意）: 追加で許す `Host` ヘッダー。

3. 起動と停止。

   ```sh
   node src/server.mjs [--host 127.0.0.1] [--port 17721] [--config .local/config.json] [--store .local/store] [--work .local/work]
   ```

   ブラウザで `http://127.0.0.1:17721/` を開く。停止は SIGINT か SIGTERM（開いているセッションを閉じてから終わる）。

## 画面でできること

- 取得元ごとの取得: 取得元、取得した版、SHA-256、エージェント、モデル一覧と既定。ビルド元の commit（`source.json`）は実行物の版と分けて表示する。取得失敗・不整合も表示する。
- チャット: 入力、message の表示、sessionId、result（`success` / `error` / `interrupted`）、継続入力、中断、終了、resume、新規セッション。
- `canUseTool`: 承認、拒否、質問への回答。

継続入力は開いた入力ストリームへの追加、中断は `abort`、終了は入出力ストリームを閉じる、で行う。

## 試験

```sh
# API の一巡（サーバーを子 process で起こし、終わったら止める）
node scripts/e2e-mock.mjs --config <config.json> --source <sourceId> [--port 17722] \
  [--say-ask <承認を出す発言>] [--say-question <質問を出す発言>] [--say-hold <返事を止める発言>]

# 画面操作の一巡（起動済みのサーバーに対して。Playwright と Chrome が要る）
node scripts/e2e-ui.mjs --base http://127.0.0.1:17721 --playwright <playwright を含む node_modules> \
  --source-row 1 --agent <agent> [--say-ask ...] [--say-question ...] [--say-hold ...] [--shot <png>]
```

`--say-*` は模擬が反応する発言。渡さない項目は SKIP と出る。Playwright はこの repo の依存に入れていない。

```sh
# LAN 公開用オプションの一巡（一時の自己署名証明書とパスコードで 127.0.0.1 に起こし、終わったら止める。openssl が要る）
node scripts/e2e-lan.mjs [--port 17731]
```

## 安全上の扱い

- 既定の待ち受けは `127.0.0.1`。`Host` と `Origin` を照合し、許可外は 403。
- loopback 以外で待ち受ける時は `--tls-cert <pem> --tls-key <pem> --auth-file <パスコードのファイル>` が無いと起動を拒否する。`--auth-file` は権限 600・16 文字以上で、TLS と一緒にだけ使える。
- `--auth-file` を付けると `/login` のパスコード入力が要る（cookie は HttpOnly / Secure / SameSite=Strict、12 時間）。GET 以外は同一 `Origin` が必須、ログイン失敗は 1 分に 5 回まで、`POST /logout` で終了。
- `--allow-cidr 192.168.1.0/24[,..]` を付けると、IPv4 の接続元がその範囲の外なら応答せず切断する。
- `--host` が `127.0.0.1` 以外の時は、設定の `allowedHosts` に無い `Host` も `<host>:<port>` だけ通す。
- ブラウザへ出すのは取得結果・message・承認要求だけ。実行ファイルの場所と環境変数はサーバー側の設定に閉じる。
- アーカイブは掲載の SHA-256 と照合してから展開し、展開先の外を指すパスは拒否する。
- 同時セッションは 6 件まで。

## 制約

- 検証用であり、本番の配布経路や認証は持たない。
- `localNodeModules` は展開物へ symlink を置くローカル検証専用の逃げ道で、配布の仕組みではない。
