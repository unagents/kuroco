import { isFailureCategory, type Failure } from './errors.js'
import { TERMINAL_STATUSES, type TerminalEvent } from './events.js'
import { IssueCollector, isObject, join, rejectUnknownKeys, reqString, type JsonObject, type Validation } from './result.js'
import type { ApprovalRequest, StartRequest } from './plugin.js'

/**
 * エージェント共通契約 v2（仕様 §6）。型と実行時スキーマ、依存なしの検査関数だけを置く（I/O・コード実行なし）。
 * v1 の型・スキーマ（events.ts）は残す。
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }
/** 取得できない値は known: false の 1 方式で表す。null・空文字・空オブジェクト・0 で代用しない。 */
export type Known<T> = { known: true; value: T } | { known: false }

interface EventBase {
  requestId: string
  seq: number
}

export const BLOCK_KINDS = ['text', 'reasoning_summary'] as const
export type BlockKind = (typeof BLOCK_KINDS)[number]
export const TOOL_OUTCOMES = ['succeeded', 'failed', 'denied', 'interrupted'] as const
export type ToolOutcome = (typeof TOOL_OUTCOMES)[number]
export const AGENT_STATES = ['starting', 'idle', 'running', 'waiting_input'] as const
export type AgentState = (typeof AGENT_STATES)[number]
export const TURN_RESULTS = ['completed', 'failed', 'cancelled'] as const
export type TurnResult = (typeof TURN_RESULTS)[number]
export const TASK_PHASES = ['started', 'updated', 'ended'] as const
export type TaskPhase = (typeof TASK_PHASES)[number]
export const NOTICE_LEVELS = ['info', 'warn', 'error'] as const
export type NoticeLevel = (typeof NOTICE_LEVELS)[number]
export const APPROVAL_KINDS = ['operation', 'plan'] as const
export type ApprovalKind = (typeof APPROVAL_KINDS)[number]
export const APPROVAL_RESOLUTIONS = ['approved', 'denied', 'withdrawn', 'expired'] as const
export type ApprovalResolution = (typeof APPROVAL_RESOLUTIONS)[number]
export const QUESTION_RESOLUTIONS = ['answered', 'cancelled', 'withdrawn', 'expired'] as const
export type QuestionResolution = (typeof QUESTION_RESOLUTIONS)[number]

export interface MessageDeltaEvent extends EventBase { type: 'message.delta'; messageId: string; blockIndex: number; block: BlockKind; textDelta: string; parentCallId?: string }
export interface MessageBlockEvent extends EventBase { type: 'message.block'; messageId: string; blockIndex: number; block: BlockKind; text: string; parentCallId?: string }
export interface ToolCalledEvent extends EventBase { type: 'tool.called'; callId: string; name: string; input: Known<JsonValue>; parentCallId?: string }
export interface ToolFinishedEvent extends EventBase { type: 'tool.finished'; callId: string; outcome: ToolOutcome; output: Known<string>; parentCallId?: string }
export interface StateEvent extends EventBase { type: 'state'; state: AgentState }
/** failure は failed の時は必須、他では持たない。 */
export interface TurnEndedEvent extends EventBase { type: 'turn.ended'; result: TurnResult; failure?: Failure }
/** result は ended の時は必須、他では持たない。 */
export interface TaskEvent extends EventBase { type: 'task'; taskId: string; phase: TaskPhase; parentCallId?: string; summary?: string; result?: Known<TurnResult> }
export interface NoticeEvent extends EventBase { type: 'notice'; level: NoticeLevel; code: string; text: string }
/** 測定対象は今回のコンテキストだけ。両方 known: false なら出さない。 */
export interface ContextUsageEvent extends EventBase { type: 'context.usage'; scope: 'current_context'; usedTokens: Known<number>; limitTokens: Known<number> }

export interface ApprovalOperation { name: string; target?: string; input: Known<JsonValue> }
export interface ApprovalRequestedEvent extends EventBase { type: 'approval.requested'; approvalId: string; kind: ApprovalKind; summary: string; operation: ApprovalOperation }
export interface ApprovalResolvedEvent extends EventBase { type: 'approval.resolved'; approvalId: string; resolution: ApprovalResolution }

export interface QuestionOption { id: string; label: string; description?: string }
export type Question =
  | { id: string; text: string; answer: 'single' | 'multiple'; required: boolean; options: QuestionOption[] }
  | { id: string; text: string; answer: 'text'; required: boolean }
export interface QuestionRequestedEvent extends EventBase { type: 'question.requested'; questionRequestId: string; questions: Question[] }
export interface QuestionResolvedEvent extends EventBase { type: 'question.resolved'; questionRequestId: string; resolution: QuestionResolution }

export type RunEventV2 =
  | MessageDeltaEvent | MessageBlockEvent | ToolCalledEvent | ToolFinishedEvent | StateEvent | TurnEndedEvent | TaskEvent
  | NoticeEvent | ContextUsageEvent | ApprovalRequestedEvent | ApprovalResolvedEvent | QuestionRequestedEvent
  | QuestionResolvedEvent | TerminalEvent

export const EVENT_TYPES_V2 = [
  'message.delta', 'message.block', 'tool.called', 'tool.finished', 'state', 'turn.ended', 'task', 'notice', 'context.usage',
  'approval.requested', 'approval.resolved', 'question.requested', 'question.resolved', 'terminal',
] as const

/** v2 の承認窓口の依頼。`approval.requested` と同じ項目を持つ。 */
export interface ApprovalRequestV2 extends ApprovalRequest {
  kind: ApprovalKind
  operation: ApprovalOperation
}

export type QuestionAnswer = { questionId: string; optionIds: string[] } | { questionId: string; text: string }
export type QuestionReply =
  | { questionRequestId: string; outcome: 'answered'; answers: QuestionAnswer[] }
  | { questionRequestId: string; outcome: 'cancelled' }

export const QUESTION_REJECT_CODES = [
  'question_unsupported', 'question_unknown', 'question_already_resolved', 'question_expired', 'question_invalid_answer', 'question_delivery_failed',
] as const
export type QuestionRejectCode = (typeof QUESTION_REJECT_CODES)[number]
export type AnswerResult = { accepted: true } | { accepted: false; code: QuestionRejectCode; message: string }

/** v2 で足す契約違反の code。どれも失敗の分類は `contract`（仕様 §6.6）。 */
export const CONTRACT_VIOLATION_CODES_V2 = [
  'plugin_event_forbidden', 'request_id_reused', 'question_request_invalid', 'capability_violation', 'interaction_violation', 'event_correlation_invalid',
] as const
export type ContractViolationCodeV2 = (typeof CONTRACT_VIOLATION_CODES_V2)[number]

/** 起動前の照合の不一致の code。どれも失敗の分類は `unsupported`（仕様 §6.7）。 */
export const START_MISMATCH_CODES_V2 = [
  'host_contract_unsupported', 'interaction_unavailable', 'interaction_mismatch', 'output_capability_missing',
] as const
export type StartMismatchCodeV2 = (typeof START_MISMATCH_CODES_V2)[number]

export const NOTICE_APPROVAL_UNAVAILABLE = 'approval_unavailable'
export const NOTICE_QUESTION_UNAVAILABLE = 'question_unavailable'

export const CONTEXT_USAGE_CAPABILITIES = ['none', 'used', 'used_and_limit'] as const
export type ContextUsageCapability = (typeof CONTEXT_USAGE_CAPABILITIES)[number]
export const INTERACTION_LEVELS = ['none', 'optional', 'required'] as const
export type InteractionLevel = (typeof INTERACTION_LEVELS)[number]

export interface OutputCapability {
  messageDelta: boolean
  reasoningSummary: boolean
  toolInput: boolean
  toolOutput: boolean
  task: boolean
  contextUsage: ContextUsageCapability
}

/** manifest v2 のモード。v1 の `ModeCapability`（id・send）へ足す。 */
export interface ModeCapabilityV2 {
  id: string
  send: boolean
  /** required: ホストが承認に応答できなければ起動しない。 */
  approval: InteractionLevel
  /** required: ホストが質問に応答できなければ起動しない。 */
  question: InteractionLevel
  output: OutputCapability
}

export interface Interaction { approval: boolean; question: boolean }
export interface RequiredOutput {
  messageDelta?: true
  reasoningSummary?: true
  toolInput?: true
  toolOutput?: true
  task?: true
  contextUsage?: 'used' | 'used_and_limit'
}

/** ホストが `start` へ渡す依頼（v1 の `StartRequest` へ足す）。 */
export interface StartRequestV2 extends StartRequest {
  /** ホストが読める契約版。省略時は [1]。 */
  hostContractVersions?: number[]
  /** ホストが応答できる対話。省略時は { approval: hostDeps.requestApproval が在るか, question: false }。 */
  interaction?: Interaction
  /** ホストが必須とする出力。 */
  requiredOutput?: RequiredOutput
}

/** runtime が v2 のプラグインの `start` へ渡す依頼。照合済みの `interaction` を持つ。 */
export interface PluginStartRequestV2 extends StartRequest {
  interaction: Interaction
}

/** v2 のプラグインが返す run ハンドル。 */
export interface PluginRunHandleV2 {
  events: AsyncIterable<RunEventV2>
  send?(message: unknown): Promise<void>
  interrupt(): Promise<void>
  close(): Promise<void>
  /** 受理済みの回答・取り消しを 1 回だけ受け取る。質問を出すモードでは必須。 */
  answerQuestion?(reply: QuestionReply): Promise<void>
}

// ---------------------------------------------------------------- スキーマ

const BOOL_OUTPUT_KEYS = ['messageDelta', 'reasoningSummary', 'toolInput', 'toolOutput', 'task'] as const

function has(values: readonly string[], v: unknown): v is string {
  return typeof v === 'string' && values.includes(v)
}

function oneOf(c: IssueCollector, path: string, o: JsonObject, key: string, values: readonly string[]): void {
  if (!has(values, o[key])) c.add(join(path, key), 'enum', `${key} must be one of ${values.join('|')}`)
}

function anyString(c: IssueCollector, path: string, o: JsonObject, key: string): void {
  if (typeof o[key] !== 'string') c.add(join(path, key), 'type', `${key} must be a string`)
}

function optId(c: IssueCollector, path: string, o: JsonObject, key: string): void {
  const v = o[key]
  if (v !== undefined && (typeof v !== 'string' || v.length === 0)) c.add(join(path, key), 'type', `${key} must be a non-empty string when present`)
}

function isCount(v: unknown): boolean {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
}

export function isJsonValue(v: unknown, depth = 0): v is JsonValue {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return true
  if (typeof v === 'number') return Number.isFinite(v)
  if (depth >= 64) return false
  if (Array.isArray(v)) return v.every((x) => isJsonValue(x, depth + 1))
  if (isObject(v)) return Object.values(v).every((x) => isJsonValue(x, depth + 1))
  return false
}

function known(c: IssueCollector, path: string, o: JsonObject, key: string, check: (v: unknown) => boolean, what: string): void {
  const p = join(path, key)
  const k = o[key]
  if (!isObject(k)) { c.add(p, 'type', `${key} must be { known: true, value } or { known: false }`); return }
  if (k['known'] === true) {
    rejectUnknownKeys(c, p, k, ['known', 'value'])
    if (!('value' in k) || k['value'] === undefined || !check(k['value'])) c.add(join(p, 'value'), 'type', `value must be ${what}`)
  } else if (k['known'] === false) {
    rejectUnknownKeys(c, p, k, ['known'])
  } else {
    c.add(join(p, 'known'), 'type', 'known must be a boolean')
  }
}

function checkFailure(c: IssueCollector, o: JsonObject, required: boolean, what: string): void {
  const f = o['failure']
  if (required) {
    if (!isObject(f)) { c.add('failure', 'required', `failed ${what} requires failure`); return }
    rejectUnknownKeys(c, 'failure', f, ['category', 'code', 'message'])
    if (!isFailureCategory(f['category'])) c.add('failure.category', 'enum', 'unknown failure category')
    reqString(c, 'failure', f, 'code')
    if (typeof f['message'] !== 'string') c.add('failure.message', 'type', 'message must be a string')
  } else if (f !== undefined) {
    c.add('failure', 'unexpected', `failure is only allowed on failed ${what}`)
  }
}

function checkQuestionShape(c: IssueCollector, p: string, q: unknown): void {
  if (!isObject(q)) { c.add(p, 'type', 'question must be an object'); return }
  const answer = q['answer']
  reqString(c, p, q, 'id')
  anyString(c, p, q, 'text')
  if (typeof q['required'] !== 'boolean') c.add(join(p, 'required'), 'type', 'required must be a boolean')
  if (answer === 'single' || answer === 'multiple') {
    rejectUnknownKeys(c, p, q, ['id', 'text', 'answer', 'required', 'options'])
    const opts = q['options']
    if (!Array.isArray(opts)) { c.add(join(p, 'options'), 'type', 'options must be an array'); return }
    opts.forEach((opt, i) => {
      const op = join(join(p, 'options'), i)
      if (!isObject(opt)) { c.add(op, 'type', 'option must be an object'); return }
      rejectUnknownKeys(c, op, opt, ['id', 'label', 'description'])
      reqString(c, op, opt, 'id')
      anyString(c, op, opt, 'label')
      if (opt['description'] !== undefined && typeof opt['description'] !== 'string') c.add(join(op, 'description'), 'type', 'description must be a string when present')
    })
  } else if (answer === 'text') {
    rejectUnknownKeys(c, p, q, ['id', 'text', 'answer', 'required'])
  } else {
    c.add(join(p, 'answer'), 'enum', 'answer must be one of single|multiple|text')
  }
}

const BASE = ['type', 'requestId', 'seq'] as const

/** v2 のイベントのスキーマ検証。未知の type・未知の項目を拒否する。相関・能力・状態は見ない。 */
export function validateEventV2(input: unknown): Validation<RunEventV2> {
  const c = new IssueCollector()
  if (!isObject(input)) { c.add('', 'type', 'event must be an object'); return c.done(() => undefined as never) }
  const type = input['type']
  reqString(c, '', input, 'requestId')
  if (!isCount(input['seq'])) c.add('seq', 'type', 'seq must be a non-negative integer')
  const keys = (...extra: string[]): void => rejectUnknownKeys(c, '', input, [...BASE, ...extra])

  switch (type) {
    case 'message.delta':
    case 'message.block': {
      const body = type === 'message.delta' ? 'textDelta' : 'text'
      keys('messageId', 'blockIndex', 'block', body, 'parentCallId')
      reqString(c, '', input, 'messageId')
      if (!isCount(input['blockIndex'])) c.add('blockIndex', 'type', 'blockIndex must be a non-negative integer')
      oneOf(c, '', input, 'block', BLOCK_KINDS)
      anyString(c, '', input, body)
      optId(c, '', input, 'parentCallId')
      break
    }
    case 'tool.called':
      keys('callId', 'name', 'input', 'parentCallId')
      reqString(c, '', input, 'callId')
      reqString(c, '', input, 'name')
      known(c, '', input, 'input', (v) => isJsonValue(v), 'a JSON value')
      optId(c, '', input, 'parentCallId')
      break
    case 'tool.finished':
      keys('callId', 'outcome', 'output', 'parentCallId')
      reqString(c, '', input, 'callId')
      oneOf(c, '', input, 'outcome', TOOL_OUTCOMES)
      known(c, '', input, 'output', (v) => typeof v === 'string', 'a string')
      optId(c, '', input, 'parentCallId')
      break
    case 'state':
      keys('state')
      oneOf(c, '', input, 'state', AGENT_STATES)
      break
    case 'turn.ended':
      keys('result', 'failure')
      oneOf(c, '', input, 'result', TURN_RESULTS)
      checkFailure(c, input, input['result'] === 'failed', 'turn')
      break
    case 'task':
      keys('taskId', 'phase', 'parentCallId', 'summary', 'result')
      reqString(c, '', input, 'taskId')
      oneOf(c, '', input, 'phase', TASK_PHASES)
      optId(c, '', input, 'parentCallId')
      if (input['summary'] !== undefined && typeof input['summary'] !== 'string') c.add('summary', 'type', 'summary must be a string when present')
      if (input['phase'] === 'ended') known(c, '', input, 'result', (v) => has(TURN_RESULTS, v), `one of ${TURN_RESULTS.join('|')}`)
      else if (input['result'] !== undefined) c.add('result', 'unexpected', 'result is only allowed on ended task')
      break
    case 'notice':
      keys('level', 'code', 'text')
      oneOf(c, '', input, 'level', NOTICE_LEVELS)
      reqString(c, '', input, 'code')
      anyString(c, '', input, 'text')
      break
    case 'context.usage': {
      keys('scope', 'usedTokens', 'limitTokens')
      if (input['scope'] !== 'current_context') c.add('scope', 'enum', 'scope must be current_context')
      known(c, '', input, 'usedTokens', isCount, 'a non-negative integer')
      known(c, '', input, 'limitTokens', isCount, 'a non-negative integer')
      const u = input['usedTokens']
      const l = input['limitTokens']
      if (isObject(u) && isObject(l) && u['known'] === false && l['known'] === false) c.add('', 'empty', 'context.usage with both values unknown must not be emitted')
      break
    }
    case 'approval.requested': {
      keys('approvalId', 'kind', 'summary', 'operation')
      reqString(c, '', input, 'approvalId')
      oneOf(c, '', input, 'kind', APPROVAL_KINDS)
      anyString(c, '', input, 'summary')
      checkApprovalOperation(c, 'operation', input['operation'])
      break
    }
    case 'approval.resolved':
      keys('approvalId', 'resolution')
      reqString(c, '', input, 'approvalId')
      oneOf(c, '', input, 'resolution', APPROVAL_RESOLUTIONS)
      break
    case 'question.requested': {
      keys('questionRequestId', 'questions')
      reqString(c, '', input, 'questionRequestId')
      const qs = input['questions']
      if (!Array.isArray(qs)) c.add('questions', 'type', 'questions must be an array')
      else qs.forEach((q, i) => checkQuestionShape(c, join('questions', i), q))
      break
    }
    case 'question.resolved':
      keys('questionRequestId', 'resolution')
      reqString(c, '', input, 'questionRequestId')
      oneOf(c, '', input, 'resolution', QUESTION_RESOLUTIONS)
      break
    case 'terminal':
      keys('status', 'failure')
      oneOf(c, '', input, 'status', TERMINAL_STATUSES)
      checkFailure(c, input, input['status'] === 'failed', 'terminal')
      break
    default:
      c.add('type', 'enum', `type must be one of ${EVENT_TYPES_V2.join('|')}`)
  }
  return c.done(() => input as unknown as RunEventV2)
}

function checkApprovalOperation(c: IssueCollector, p: string, op: unknown): void {
  if (!isObject(op)) { c.add(p, 'type', 'operation must be an object'); return }
  rejectUnknownKeys(c, p, op, ['name', 'target', 'input'])
  reqString(c, p, op, 'name')
  if (op['target'] !== undefined && typeof op['target'] !== 'string') c.add(join(p, 'target'), 'type', 'target must be a string when present')
  known(c, p, op, 'input', (v) => isJsonValue(v), 'a JSON value')
}

/** v2 の承認窓口の依頼（プラグイン → runtime）のスキーマ検証。 */
export function validateApprovalRequestV2(input: unknown): Validation<ApprovalRequestV2> {
  const c = new IssueCollector()
  if (!isObject(input)) { c.add('', 'type', 'approval request must be an object'); return c.done(() => undefined as never) }
  rejectUnknownKeys(c, '', input, ['requestId', 'approvalId', 'kind', 'summary', 'operation'])
  reqString(c, '', input, 'requestId')
  reqString(c, '', input, 'approvalId')
  oneOf(c, '', input, 'kind', APPROVAL_KINDS)
  anyString(c, '', input, 'summary')
  checkApprovalOperation(c, 'operation', input['operation'])
  return c.done(() => input as unknown as ApprovalRequestV2)
}

/**
 * `question.requested` の中身の検査（スキーマを通った後）。違反は契約違反 `question_request_invalid`。
 * 違反の文面を返す。問題が無ければ undefined。
 */
export function checkQuestionRequest(questions: readonly Question[]): string | undefined {
  if (questions.length === 0) return 'question.requested must have at least one question'
  const ids = new Set<string>()
  for (const q of questions) {
    if (ids.has(q.id)) return `duplicate question id: ${q.id}`
    ids.add(q.id)
    if (q.answer === 'text') continue
    if (q.options.length === 0) return `question ${q.id} has no options`
    const optIds = new Set<string>()
    for (const o of q.options) {
      if (optIds.has(o.id)) return `duplicate option id in question ${q.id}: ${o.id}`
      optIds.add(o.id)
    }
  }
  return undefined
}

/** 回答から `questionRequestId` だけを読む。読めなければ undefined。 */
export function readQuestionRequestId(reply: unknown): string | undefined {
  if (!isObject(reply)) return undefined
  const id = reply['questionRequestId']
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

export type ResolvedReply = { ok: true; reply: QuestionReply } | { ok: false; message: string }

function onlyKeys(o: JsonObject, known: readonly string[]): string | undefined {
  return Object.keys(o).find((k) => !known.includes(k))
}

/**
 * 回答の検査（仕様 §6.4）。通った時は、プラグインへ渡す形（必須でない質問の空の回答を省いた物）を返す。
 * 違反は `question_invalid_answer` で拒否する。runtime は空白を削らない。
 */
export function resolveQuestionReply(questions: readonly Question[], input: unknown): ResolvedReply {
  const bad = (message: string): ResolvedReply => ({ ok: false, message })
  if (!isObject(input)) return bad('reply must be an object')
  const questionRequestId = readQuestionRequestId(input)
  if (questionRequestId === undefined) return bad('questionRequestId must be a non-empty string')
  const outcome = input['outcome']
  if (outcome === 'cancelled') {
    const extra = onlyKeys(input, ['questionRequestId', 'outcome'])
    if (extra !== undefined) return bad(`unknown key: ${extra}`)
    return { ok: true, reply: { questionRequestId, outcome: 'cancelled' } }
  }
  if (outcome !== 'answered') return bad('outcome must be answered or cancelled')
  const extra = onlyKeys(input, ['questionRequestId', 'outcome', 'answers'])
  if (extra !== undefined) return bad(`unknown key: ${extra}`)
  const answers = input['answers']
  if (!Array.isArray(answers)) return bad('answers must be an array')

  const byId = new Map(questions.map((q) => [q.id, q]))
  const seen = new Set<string>()
  const answered = new Set<string>()
  const out: QuestionAnswer[] = []
  for (const a of answers as unknown[]) {
    if (!isObject(a)) return bad('answer must be an object')
    const questionId = a['questionId']
    if (typeof questionId !== 'string') return bad('questionId must be a string')
    const q = byId.get(questionId)
    if (!q) return bad(`unknown question id: ${questionId}`)
    if (seen.has(questionId)) return bad(`duplicate question id: ${questionId}`)
    seen.add(questionId)
    if (q.answer === 'text') {
      const k = onlyKeys(a, ['questionId', 'text'])
      if (k !== undefined) return bad(`question ${questionId} takes text, got ${k}`)
      const text = a['text']
      if (typeof text !== 'string') return bad(`question ${questionId} requires text`)
      if (text.length === 0) continue
      out.push({ questionId, text })
    } else {
      const k = onlyKeys(a, ['questionId', 'optionIds'])
      if (k !== undefined) return bad(`question ${questionId} takes optionIds, got ${k}`)
      const optionIds = a['optionIds']
      if (!Array.isArray(optionIds)) return bad(`question ${questionId} requires optionIds`)
      const picked = new Set<string>()
      for (const id of optionIds as unknown[]) {
        if (typeof id !== 'string') return bad(`option id of question ${questionId} must be a string`)
        if (!q.options.some((o) => o.id === id)) return bad(`unknown option id in question ${questionId}: ${id}`)
        if (picked.has(id)) return bad(`duplicate option id in question ${questionId}: ${id}`)
        picked.add(id)
      }
      if (q.answer === 'single' && picked.size > 1) return bad(`question ${questionId} takes a single option`)
      if (picked.size === 0) continue
      out.push({ questionId, optionIds: [...picked] })
    }
    answered.add(questionId)
  }
  for (const q of questions) {
    if (q.required && !answered.has(q.id)) return bad(`required question is not answered: ${q.id}`)
  }
  return { ok: true, reply: { questionRequestId, outcome: 'answered', answers: out } }
}

/** 宣言した能力と食い違うイベントか（仕様 §6.2 の表）。食い違えば文面を返す。違反は `capability_violation`。 */
export function checkCapability(e: RunEventV2, output: OutputCapability): string | undefined {
  switch (e.type) {
    case 'message.delta':
      if (!output.messageDelta) return 'message.delta while messageDelta is false'
      if (e.block === 'reasoning_summary' && !output.reasoningSummary) return 'reasoning_summary while reasoningSummary is false'
      return undefined
    case 'message.block':
      if (e.block === 'reasoning_summary' && !output.reasoningSummary) return 'reasoning_summary while reasoningSummary is false'
      return undefined
    case 'tool.called':
      return !output.toolInput && e.input.known ? 'tool input is known while toolInput is false' : undefined
    case 'tool.finished':
      return !output.toolOutput && e.output.known ? 'tool output is known while toolOutput is false' : undefined
    case 'task':
      return output.task ? undefined : 'task while task is false'
    case 'context.usage':
      if (output.contextUsage === 'none') return 'context.usage while contextUsage is none'
      if (output.contextUsage === 'used' && e.limitTokens.known) return 'limitTokens is known while contextUsage is used'
      return undefined
    default:
      return undefined
  }
}

/** manifest v2 のモードの追加項目（approval・question・output）を検査して読む。 */
export function checkModeV2Fields(c: IssueCollector, p: string, m: JsonObject): Pick<ModeCapabilityV2, 'approval' | 'question' | 'output'> | undefined {
  const before = c.issues.length
  for (const key of ['approval', 'question'] as const) {
    if (m[key] === undefined) c.add(join(p, key), 'required', `${key} is required`)
    else oneOf(c, p, m, key, INTERACTION_LEVELS)
  }
  const o = m['output']
  const op = join(p, 'output')
  if (o === undefined) c.add(op, 'required', 'output is required')
  else if (!isObject(o)) c.add(op, 'type', 'output must be an object')
  else {
    rejectUnknownKeys(c, op, o, [...BOOL_OUTPUT_KEYS, 'contextUsage'])
    for (const key of BOOL_OUTPUT_KEYS) {
      if (typeof o[key] !== 'boolean') c.add(join(op, key), 'type', `${key} must be a boolean`)
    }
    oneOf(c, op, o, 'contextUsage', CONTEXT_USAGE_CAPABILITIES)
  }
  if (c.issues.length !== before) return undefined
  const out = o as JsonObject
  return {
    approval: m['approval'] as InteractionLevel,
    question: m['question'] as InteractionLevel,
    output: {
      messageDelta: out['messageDelta'] as boolean,
      reasoningSummary: out['reasoningSummary'] as boolean,
      toolInput: out['toolInput'] as boolean,
      toolOutput: out['toolOutput'] as boolean,
      task: out['task'] as boolean,
      contextUsage: out['contextUsage'] as ContextUsageCapability,
    },
  }
}

export function isModeV2(m: { id: string; send: boolean }): m is ModeCapabilityV2 {
  return 'output' in m && 'approval' in m && 'question' in m
}

export type StartNegotiation =
  | { ok: true; interaction: Interaction }
  | { ok: false; code: StartMismatchCodeV2 | 'invalid_start_request'; message: string }

export interface StartNegotiationInput {
  /** プラグインの manifest の契約版（runtime が扱える版である事は確認済み）。 */
  contractVersion: number
  mode: { id: string; send: boolean } | ModeCapabilityV2
  /** ホストの依頼。`hostContractVersions`・`interaction`・`requiredOutput` だけを読む。 */
  request: unknown
  /** `hostDeps.requestApproval` が在るか。 */
  hasApprovalWindow: boolean
}

/**
 * 起動前の照合（仕様 §6.7）。プラグインのコードを起動する前に呼ぶ。不一致は分類 `unsupported`。
 * 順は表のとおり: 契約版 → required の対話 → 窓口の有無 → 必須の出力。
 */
export function negotiateStart(a: StartNegotiationInput): StartNegotiation {
  const bad = (code: StartMismatchCodeV2 | 'invalid_start_request', message: string): StartNegotiation => ({ ok: false, code, message })
  const req: JsonObject = isObject(a.request) ? a.request : {}

  const hv = req['hostContractVersions']
  let versions: number[] = [1]
  if (hv !== undefined) {
    if (!Array.isArray(hv) || hv.length === 0 || !hv.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 1)) {
      return bad('invalid_start_request', 'hostContractVersions must be a non-empty array of positive integers')
    }
    versions = hv as number[]
  }
  const it = req['interaction']
  let interaction: Interaction = { approval: a.hasApprovalWindow, question: false }
  if (it !== undefined) {
    if (!isObject(it) || typeof it['approval'] !== 'boolean' || typeof it['question'] !== 'boolean' || onlyKeys(it, ['approval', 'question']) !== undefined) {
      return bad('invalid_start_request', 'interaction must be { approval: boolean, question: boolean }')
    }
    interaction = { approval: it['approval'], question: it['question'] }
  }
  const ro = req['requiredOutput']
  if (ro !== undefined) {
    if (!isObject(ro) || onlyKeys(ro, [...BOOL_OUTPUT_KEYS, 'contextUsage']) !== undefined
      || BOOL_OUTPUT_KEYS.some((k) => ro[k] !== undefined && ro[k] !== true)
      || (ro['contextUsage'] !== undefined && ro['contextUsage'] !== 'used' && ro['contextUsage'] !== 'used_and_limit')) {
      return bad('invalid_start_request', 'requiredOutput has an unknown key or value')
    }
  }

  if (!versions.includes(a.contractVersion)) {
    return bad('host_contract_unsupported', `plugin uses contract v${a.contractVersion}, host reads v${versions.join(', v')}`)
  }
  const mode = isModeV2(a.mode) ? a.mode : undefined
  if (mode) {
    for (const key of ['approval', 'question'] as const) {
      if (mode[key] === 'required' && !interaction[key]) return bad('interaction_unavailable', `mode ${mode.id} requires ${key}, host cannot respond`)
    }
  }
  if (interaction.approval && !a.hasApprovalWindow) return bad('interaction_mismatch', 'interaction.approval is true but hostDeps.requestApproval is missing')
  if (isObject(ro)) {
    for (const key of BOOL_OUTPUT_KEYS) {
      if (ro[key] === true && !(mode?.output[key] ?? false)) return bad('output_capability_missing', `mode ${a.mode.id} does not provide ${key}`)
    }
    const need = ro['contextUsage']
    const got = mode?.output.contextUsage ?? 'none'
    if (need !== undefined && got !== 'used_and_limit' && !(need === 'used' && got === 'used')) {
      return bad('output_capability_missing', `mode ${a.mode.id} does not provide contextUsage ${String(need)}`)
    }
  }
  return { ok: true, interaction }
}
