import type { HostDeps, StartRequest } from './plugin.js'
import type { HostRunHandle, HostRunHandleV1 } from './host-v2.js'
import { isModeV2, type StartRequestV2 } from './v2.js'
import type { Capabilities, ModelEntry, PluginManifest, SettingDef } from './manifest.js'
import type { Target } from './target.js'

/**
 * ホスト公開API（仕様 §2）の型。実装は packages/runtime の `createKuroco` が返す。
 * ここは型と、manifest からカタログ用情報を作る純関数だけを置く（I/O・コード実行なし）。
 */

/** 取得元: 許可済みHTTPS版一覧JSONのURL。 */
export interface PluginSource {
  versionListUrl: string
}

/** `inspectSource` が返す版候補のメタデータ。採用はしない。 */
export interface AvailableVersion {
  version: string
  target: Target
  /** 版一覧に掲載されたアーカイブのSHA-256。 */
  sha256: string
  /** 版一覧JSONの `archive` をそのまま返す（相対参照は相対のまま。解決済みURLにしない）。取得の入力には使わない。 */
  archive: string
  pluginIds: string[]
}

export interface PrepareRequest {
  source: PluginSource
  /** 完全一致の版。範囲指定・最新解決はしない。 */
  version: string
  target: Target
  /** 指定があれば必ず照合する。省略時は版一覧掲載のダイジェストを照合する。 */
  expectedDigest?: string
  signal?: AbortSignal
}

/**
 * `listModels` の要素。検証済みmanifest由来（id・表示名・既定）。独自フォールバックなし。
 * `default` は省略できるが、検証済みmanifestでは `default: true` がちょうど1件ある。
 */
export type ModelInfo = ModelEntry

/** プラグイン1件のカタログ用情報。manifest由来でシリアライズ可能。entrypoint等のロード用情報は含めない。 */
export interface PluginInfo {
  pluginId: string
  version: string
  contractVersion: number
  /** 表示用の静的能力。実行時の可用性（probe）とは別。 */
  capabilities: Capabilities
  targets: Target[]
  models: ModelInfo[]
  /** 固有設定の型と既定値。 */
  settings: Record<string, SettingDef>
}

/** `preparePlugin` の `info`。カタログ用のシリアライズ可能な情報。 */
export interface PreparedInfo {
  source: PluginSource
  version: string
  target: Target
  /** 照合済みアーカイブのSHA-256。別ホストは同じ取得先・版・ハッシュから自分の ref を再構成する。 */
  sha256: string
  plugins: PluginInfo[]
}

declare const preparedRefBrand: unique symbol
/** 当該ホスト・当該runtimeでだけ使える不透明参照。シリアライズ・他ホストへの受け渡しはしない。 */
export interface PreparedRef {
  readonly [preparedRefBrand]: true
}

export interface PreparedPlugin {
  info: PreparedInfo
  ref: PreparedRef
}

export interface CreateAgentOptions {
  pluginId: string
  hostDeps: HostDeps
}

/** 共通ハンドル。実行コードのロードは最初の `start` 時。 */
export interface Agent {
  /** `hostContractVersions` を渡したホストは、ハンドルの `contractVersion` を見てイベントを読む。 */
  start(req: StartRequestV2 & { hostContractVersions: number[] }, signal?: AbortSignal): Promise<HostRunHandle>
  /** `hostContractVersions` を渡さないホストは v1 だけを読む（省略時は [1]）。 */
  start(req: StartRequest, signal?: AbortSignal): Promise<HostRunHandleV1>
  start(req: StartRequestV2, signal?: AbortSignal): Promise<HostRunHandle>
}

export interface Kuroco {
  inspectSource(source: PluginSource, signal?: AbortSignal): Promise<AvailableVersion[]>
  preparePlugin(req: PrepareRequest): Promise<PreparedPlugin>
  /** 同期。プラグインコードを実行しない。 */
  listModels(ref: PreparedRef, pluginId: string): ModelInfo[]
  /** 参照とIDを結び付けるだけ。ロードも実行もしない。 */
  createAgent(ref: PreparedRef, options: CreateAgentOptions): Agent
}

/** 検証済みmanifestからカタログ用情報を作る。入力を共有しない複製を返す。 */
export function pluginInfoFromManifest(m: PluginManifest): PluginInfo {
  return {
    pluginId: m.pluginId,
    version: m.version,
    contractVersion: m.contractVersion,
    capabilities: { modes: m.capabilities.modes.map((x) => (isModeV2(x) ? { ...x, output: { ...x.output } } : { ...x })), resume: m.capabilities.resume },
    targets: m.targets.map((t) => ({ ...t })),
    models: m.models.map((x) => ({ ...x })),
    settings: Object.fromEntries(Object.entries(m.settings).map(([k, d]) => [k, d.values ? { ...d, values: [...d.values] } : { ...d }])),
  }
}
