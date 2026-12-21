import { validateEvent } from './events.js'
import { IssueCollector, type SchemaIssue, type Validation } from './result.js'
import type { AgentInstance, AgentPlugin, RunHandle } from './plugin.js'
import type { RunEvent } from './events.js'

/**
 * 実行時の形状検査。型チェックだけでは受入せず、runtime が export・生成インスタンス・
 * runハンドル・イベントを実行時にも検証するための共通関数。ここではコードを呼ばない
 * （`create`/`probe`/`start` を実行しない）。
 */

function isFn(v: unknown): boolean { return typeof v === 'function' }
function obj(v: unknown): v is Record<string, unknown> { return (typeof v === 'object' && v !== null) || typeof v === 'function' }

export function validateAgentPluginShape(mod: unknown): Validation<AgentPlugin> {
  const c = new IssueCollector()
  if (!obj(mod)) c.add('', 'type', 'default export must be an object')
  else if (!isFn(mod['create'])) c.add('create', 'type', 'create must be a function')
  return c.done(() => mod as unknown as AgentPlugin)
}

export function validateAgentInstanceShape(inst: unknown): Validation<AgentInstance> {
  const c = new IssueCollector()
  if (!obj(inst)) c.add('', 'type', 'instance must be an object')
  else {
    if (!isFn(inst['probe'])) c.add('probe', 'type', 'probe must be a function')
    if (!isFn(inst['start'])) c.add('start', 'type', 'start must be a function')
  }
  return c.done(() => inst as unknown as AgentInstance)
}

export function validateRunHandleShape(h: unknown): Validation<RunHandle> {
  const c = new IssueCollector()
  if (!obj(h)) c.add('', 'type', 'run handle must be an object')
  else {
    const ev = h['events']
    if (!obj(ev) || !isFn((ev as Record<symbol, unknown>)[Symbol.asyncIterator])) c.add('events', 'type', 'events must be AsyncIterable')
    if (!isFn(h['interrupt'])) c.add('interrupt', 'type', 'interrupt must be a function')
    if (!isFn(h['close'])) c.add('close', 'type', 'close must be a function')
    if (h['send'] !== undefined && !isFn(h['send'])) c.add('send', 'type', 'send must be a function when present')
  }
  return c.done(() => h as unknown as RunHandle)
}

export type SequenceViolationCode =
  | 'invalid_event' | 'request_id_mismatch' | 'seq_gap' | 'missing_terminal' | 'duplicate_terminal' | 'event_after_terminal'

export interface SequenceViolation {
  code: SequenceViolationCode
  index: number
  message: string
  issues?: SchemaIssue[]
}

/**
 * プラグインが出した生のイベント列が規約に合うかを検査する（適合性チェック）。
 * 規約: 各イベントが妥当／requestId一致／seq が 0 から連番／終端がちょうど1回で最後。
 * runtime は同じ規約で「重複終端・終端後イベントを落とす」「終端不足を共通失敗で閉じる」。
 */
export function checkEventSequence(events: readonly unknown[], expectedRequestId?: string): SequenceViolation[] {
  const out: SequenceViolation[] = []
  let terminals = 0
  let afterTerminal = false
  let expectSeq = 0
  events.forEach((raw, index) => {
    const v = validateEvent(raw)
    if (!v.ok) { out.push({ code: 'invalid_event', index, message: 'invalid event', issues: v.issues }); return }
    const e: RunEvent = v.value
    if (expectedRequestId !== undefined && e.requestId !== expectedRequestId) {
      out.push({ code: 'request_id_mismatch', index, message: `requestId ${e.requestId} != ${expectedRequestId}` })
    }
    if (afterTerminal) {
      out.push({ code: e.type === 'terminal' ? 'duplicate_terminal' : 'event_after_terminal', index, message: `${e.type} after terminal` })
      if (e.type === 'terminal') terminals++
      return
    }
    if (e.seq !== expectSeq) out.push({ code: 'seq_gap', index, message: `seq ${e.seq}, expected ${expectSeq}` })
    expectSeq = e.seq + 1
    if (e.type === 'terminal') { terminals++; afterTerminal = true }
  })
  if (terminals === 0) out.push({ code: 'missing_terminal', index: events.length, message: 'no terminal event' })
  return out
}
