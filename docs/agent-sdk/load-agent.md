# LoadAgent

Bantouから利用するKurocoの配布物取得・モデル選択の仕様。実行SDKの仕様は [sdk.md](./sdk.md)。

## 公開I/F

```ts
import { LoadAgent } from '@kuroco/runtime'

const loader = new LoadAgent({ store, resolveSourceAccess })
const info = await loader.load({ versionListUrl, version, sha256 })
const names = loader.listAgents()
const agent = loader.getAgent(names[0])
const models = agent.listModels()
const model = agent.getModel() // または agent.getModel(modelName)
```

| 操作 | 入出力 |
|---|---|
| `new LoadAgent({store, resolveSourceAccess})` | 既存のKurocoのローカルストア設定と取得元認証の解決関数。インスタンスは1配布物を表す。 |
| `load(repo)` | 取得元のHTTPS版一覧URL、任意の厳密な版・当該ホスト用SHA-256。版省略時は対応環境の最新正式版を採用。検証・配置が成功した配布物の版、取得元、target、SHA-256を返す。 |
| `listAgents()` | 配布物に含まれるエージェント識別名の一覧。 |
| `getAgent(name)` | エージェント定義（識別名、表示名、版、モデル定義、設定定義、公開された対応環境）。 |
| `agent.listModels()` | 識別名・表示名・既定の一覧。 |
| `agent.getModel()` / `agent.getModel(name)` | 組み込み既定または指定モデルの定義。 |
| `agent.probe()` | 当該ホストで実行可能かを確認し、可否・理由を返す。設定画面の現行可用性確認に使う。 |

`getModel` の返却値は識別名などの表示用メタデータと、検証済み配布物・プラグインへのローカル参照を持つ。名前が重複する場合も配布元・エージェント・版で区別する。モデル未定義、未ロード、無効な版は明示エラー。既定はプラグイン定義にちょうど1つ。DB/通信には参照を保存せず、取得元・版・エージェント識別名・モデル識別名を保存する。

## 取得と検証

既存の [version list](../packages/contract/src/versions.ts)、[manifest](../packages/contract/src/manifest.ts)、[runtime](../packages/runtime/src/index.ts) のダウンロード・展開・検証・動的import機構を再利用する。

- 公開／非公開とも許可済みHTTPS配布元の版一覧JSON→OS/CPU/runtime対応のビルド済みtar.gz→SHA-256検証→manifest/入口検証→版別ストアに原子的に配置する。
- 取得時に必要な認証は既存 resolveSourceAccess を使う。取得元・許可済み接続先にだけ送信し、プラグイン実行時の環境へ渡さない。各ホストが自律取得できるローカル資格情報を使う。
- 準備済みの別版を保持し、取得失敗時は既存の正常配布物を変えない。指定版と異なる版での起動はしない。
- 配布物は依存を含み自己完結したESM入口を持つ。Node/Bunの対象とネイティブ部品の対応環境をmanifestで検証する。入口コードのimportはprobeまたは実行時。ロード済みモジュールは版・target・digestごとに再利用し、会話インスタンスは独立。
- 取得・manifest解釈・検証・import・モデルへの紐付けはKurocoが完結する。Bantouがcatalogのために読むのは上記の返却情報だけ。

## パッケージ

- `@kuroco/contract`：モデル・manifest・SDK公開型・プラグイン実装の共通契約。各プラグインの開発時依存。
- `@kuroco/runtime`：LoadAgentとcreateKuroco。Bantouの依存。
- 配布物には契約版を明記し、既存の契約版1/2と新SDK契約を識別して読み違いを防ぐ。今回のBantou接続は新SDK契約に一本化し、旧版の公開成果物は既存の版として保持する。

## 確認条件

一つの配布物からClaude/Codex両方の定義を選択でき、別の非公開配布物からJAIを選択できること。正しい版の取得、再利用、破損・不一致・非対応環境の拒否、既定／指定モデル選択をNode/Bunで確認する。配布元からの取得だけで新しい対応版を追加できること。
