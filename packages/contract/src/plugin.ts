import type { RunEvent } from './events.js'
import type { SettingValue } from './manifest.js'

export interface LogEntry {
  level: 'debug' | 'info' | 'warn' | 'error'
  message: string
}

export interface ApprovalRequest {
  requestId: string
  approvalId: string
  summary: string
}

export interface ApprovalDecision {
  approved: boolean
}

/**
 * ホストが渡す限定された依存。取得用の資格情報は含めない。DIはサンドボックスではない。
 */
export interface HostDeps {
  log(entry: LogEntry): void
  /** 承認窓口。可否の判断はホストが行う。 */
  requestApproval?(req: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalDecision>
}

export interface ProbeRequest {
  settings?: Readonly<Record<string, SettingValue>>
}

/** 実行時の可用性（認証・CLI有無等）。静的能力（manifest）とは分ける。 */
export interface ProbeResult {
  available: boolean
  reason?: string
}

export interface StartRequest {
  requestId: string
  mode: string
  modelId: string
  /** 入力。JSONで表せる値。 */
  input: unknown
  /** 明示された時だけセッション再開。 */
  resumeRef?: string
  settings?: Readonly<Record<string, SettingValue>>
}

export interface RunHandle {
  events: AsyncIterable<RunEvent>
  /** 対応するモードのみ実装する。 */
  send?(message: unknown): Promise<void>
  /** 冪等。 */
  interrupt(): Promise<void>
  /** 冪等。 */
  close(): Promise<void>
}

export interface AgentInstance {
  probe(req: ProbeRequest, signal?: AbortSignal): Promise<ProbeResult>
  start(req: StartRequest, signal?: AbortSignal): Promise<RunHandle>
}

/** 作者向け契約。パックの入口はこれに準拠する既定exportにする。 */
export interface AgentPlugin {
  create(deps: HostDeps): AgentInstance
}
