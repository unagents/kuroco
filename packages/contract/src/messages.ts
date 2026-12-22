import { isObject, type SchemaIssue, type Validation } from './result.js'

/**
 * 出力 message の共通契約（9 種）。正本は bantou の agent-message-formats.md。
 * kind と sessionId は Framework が付ける。作者は MessageWriter へそれ以外の欄だけを渡す。
 */
export type ClientRef = { kind: string; id?: string; label?: string }
export type AttachmentRef = { id: string; name?: string; mimeType?: string }
export type RunUsage = { contextTokens: number | null; contextWindow: number | null }
/** 値の集合は利用側が正本を持つ。Framework は空でない文字列である事だけを検査する。 */
export type RunErrorCode = string

export type UserMessageBody = {
  kind: 'user_message'; sessionId: string; text: string; attachments?: AttachmentRef[]; from: ClientRef; queued: boolean; undelivered?: boolean }
export type AssistantBlockBody = {
  kind: 'assistant_block'; sessionId: string; messageId: string; index: number; block: 'text' | 'thinking'; text: string
  thinkingTokens?: number; parentToolUseId?: string }
export type ToolCallBody = {
  kind: 'tool_call'; sessionId: string; toolUseId: string; name: string; input: unknown
  parentToolUseId?: string; truncated?: boolean; originalBytes?: number }
export type ToolResultBody = {
  kind: 'tool_result'; sessionId: string; toolUseId: string; content: unknown; isError: boolean
  outcome?: 'denied' | 'interrupted'; backgrounded?: true; parentToolUseId?: string; truncated?: boolean; originalBytes?: number }
export type TaskBody = {
  kind: 'task'; sessionId: string; taskId: string; phase: 'started' | 'updated' | 'notification'
  toolUseId?: string; summary?: string; taskType?: string; backgrounded?: boolean; taskStatus?: string; ownedBySubagent?: true }
export type StatusBody = {
  kind: 'status'; sessionId: string; state: 'starting' | 'idle' | 'running' | 'waiting_ask' | 'stopped' | 'error'
  permissionMode?: string; model?: string; cause?: 'output'; record?: true; stateOnly?: true }
export type ContextBody = {
  kind: 'context'; sessionId: string; totalTokens: number; percentage: number; windowTokens?: number; model?: string }
export type ResultBody = {
  kind: 'result'; sessionId: string; type: 'success' | 'error' | 'interrupted'
  finalText?: string; structuredOutput?: unknown; usage?: RunUsage; durationMs?: number; signal?: string | null; timedOut?: boolean
  error?: { code: RunErrorCode; message: string }; reason?: string }
export type NoticeBody = {
  kind: 'notice'; sessionId: string; level: 'info' | 'warn' | 'error'; code: string; text: string; toolUseId?: string; agentId?: string }

export type Message =
  | UserMessageBody | AssistantBlockBody | ToolCallBody | ToolResultBody | TaskBody | StatusBody | ContextBody | ResultBody | NoticeBody
export type MessageKind = Message['kind']

export const MESSAGE_KINDS = [
  'user_message', 'assistant_block', 'tool_call', 'tool_result', 'task', 'status', 'context', 'result', 'notice',
] as const satisfies readonly MessageKind[]

type Check = (v: unknown) => string | undefined
type Fields = Readonly<Record<string, readonly [required: boolean, check: Check]>>

const text: Check = (v) => (typeof v === 'string' ? undefined : 'must be a string')
const id: Check = (v) => (typeof v === 'string' && v.length > 0 ? undefined : 'must be a non-empty string')
const flag: Check = (v) => (typeof v === 'boolean' ? undefined : 'must be a boolean')
const onlyTrue: Check = (v) => (v === true ? undefined : 'must be true when present')
const count: Check = (v) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? undefined : 'must be a non-negative integer')
const amount: Check = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? undefined : 'must be a non-negative finite number')
const any: Check = () => undefined
const oneOf = (...values: string[]): Check => (v) => (typeof v === 'string' && values.includes(v) ? undefined : `must be one of ${values.join('|')}`)
const orNull = (c: Check): Check => (v) => (v === null ? undefined : c(v))
const listOf = (c: Check): Check => (v) => {
  if (!Array.isArray(v)) return 'must be an array'
  for (const [i, x] of v.entries()) { const e = c(x); if (e !== undefined) return `[${i}] ${e}` }
  return undefined
}
const shape = (fields: Fields): Check => (v) => {
  const first = checkFields(v, fields)[0]
  return first === undefined ? undefined : `${first.path} ${first.message}`.trim()
}
const R = (c: Check) => [true, c] as const
const O = (c: Check) => [false, c] as const

/** 未知の欄は拒否する。必須の欄が無い・型が違う時も issue にする。値が undefined の欄は無い物として扱う。 */
function checkFields(v: unknown, fields: Fields): SchemaIssue[] {
  if (!isObject(v)) return [{ path: '', code: 'type', message: 'must be an object' }]
  const issues: SchemaIssue[] = []
  for (const k of Object.keys(v)) {
    if (!Object.prototype.hasOwnProperty.call(fields, k)) issues.push({ path: k, code: 'unknown_key', message: `unknown key: ${k}` })
  }
  for (const [k, [required, check]] of Object.entries(fields)) {
    const x = v[k]
    if (x === undefined) {
      if (required) issues.push({ path: k, code: 'required', message: `${k} is required` })
      continue
    }
    const e = check(x)
    if (e !== undefined) issues.push({ path: k, code: 'type', message: e })
  }
  return issues
}

const CLIENT = shape({ kind: R(id), id: O(text), label: O(text) })
const ATTACHMENT = shape({ id: R(id), name: O(text), mimeType: O(text) })
const USAGE = shape({ contextTokens: R(orNull(amount)), contextWindow: R(orNull(amount)) })
const RUN_ERROR = shape({ code: R(id), message: R(text) })

/** kind と sessionId を除いた欄の定義。 */
const BODY: Readonly<Record<MessageKind, Fields>> = {
  user_message: { text: R(text), attachments: O(listOf(ATTACHMENT)), from: R(CLIENT), queued: R(flag), undelivered: O(flag) },
  assistant_block: { messageId: R(id), index: R(count), block: R(oneOf('text', 'thinking')), text: R(text), thinkingTokens: O(count), parentToolUseId: O(id) },
  tool_call: { toolUseId: R(id), name: R(id), input: R(any), parentToolUseId: O(id), truncated: O(flag), originalBytes: O(count) },
  tool_result: {
    toolUseId: R(id), content: R(any), isError: R(flag), outcome: O(oneOf('denied', 'interrupted')), backgrounded: O(onlyTrue),
    parentToolUseId: O(id), truncated: O(flag), originalBytes: O(count),
  },
  task: {
    taskId: R(id), phase: R(oneOf('started', 'updated', 'notification')), toolUseId: O(id), summary: O(text), taskType: O(text),
    backgrounded: O(flag), taskStatus: O(text), ownedBySubagent: O(onlyTrue),
  },
  status: {
    state: R(oneOf('starting', 'idle', 'running', 'waiting_ask', 'stopped', 'error')), permissionMode: O(text), model: O(text),
    cause: O(oneOf('output')), record: O(onlyTrue), stateOnly: O(onlyTrue),
  },
  context: { totalTokens: R(amount), percentage: R(amount), windowTokens: O(amount), model: O(text) },
  result: {
    type: R(oneOf('success', 'error', 'interrupted')), finalText: O(text), structuredOutput: O(any), usage: O(USAGE), durationMs: O(amount),
    signal: O(orNull(text)), timedOut: O(flag), error: O(RUN_ERROR), reason: O(text),
  },
  notice: { level: R(oneOf('info', 'warn', 'error')), code: R(id), text: R(text), toolUseId: O(id), agentId: O(id) },
}

export function isMessageKind(v: unknown): v is MessageKind {
  return typeof v === 'string' && (MESSAGE_KINDS as readonly string[]).includes(v)
}

/** MessageWriter へ渡された欄（kind・sessionId を含まない）を検査する。問題が無ければ空の配列。 */
export function validateMessagePayload(kind: unknown, body: unknown): SchemaIssue[] {
  if (!isMessageKind(kind)) return [{ path: 'kind', code: 'enum', message: `kind must be one of ${MESSAGE_KINDS.join('|')}` }]
  return checkFields(body, BODY[kind])
}

/** stream に流れた message（kind・sessionId を含む）を検査する。利用側・試験で使う。 */
export function validateMessage(v: unknown): Validation<Message> {
  if (!isObject(v)) return { ok: false, issues: [{ path: '', code: 'type', message: 'message must be an object' }] }
  const { kind, sessionId, ...body } = v
  const issues = validateMessagePayload(kind, body)
  if (typeof sessionId !== 'string' || sessionId.length === 0) issues.push({ path: 'sessionId', code: 'type', message: 'sessionId must be a non-empty string' })
  return issues.length === 0 ? { ok: true, value: v as Message } : { ok: false, issues }
}
