import { KurocoError } from './errors.js'
import {
  MESSAGE_KINDS,
  validateMessagePayload,
  type AssistantBlockBody, type AttachmentRef, type ContextBody, type Message, type NoticeBody, type ResultBody, type StatusBody,
  type TaskBody, type ToolCallBody, type ToolResultBody, type UserMessageBody,
} from './messages.js'

/** 継続入力の 1 件。 */
export type PromptInput = { text: string; attachments?: AttachmentRef[] }
/** 単発の入力（文字列）か、開いたままの入力 stream。入力 stream を閉じるとセッションの終了になる。 */
export type Prompt = string | AsyncIterable<PromptInput>

export type PermissionResult =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown> }
  | { behavior: 'deny'; message: string }
/** Tool の承認・質問の窓口。判断は利用側が行い、plugin が実際の実行先へ接合する。 */
export type CanUseTool = (
  toolName: string, input: Record<string, unknown>, request: { toolUseId?: string; title?: string },
) => Promise<PermissionResult>

/** 共通 options。未対応の項目は各 plugin が明示する（notice か失敗）。モデルの指定はここに入れない。 */
export interface Options {
  resume?: string
  sessionId?: string
  systemPrompt?: string | { type: 'preset'; preset: string; append?: string }
  permissionMode?: string
  mcpServers?: Record<string, unknown>
  cwd?: string
  env?: Record<string, string | undefined>
  allowedTools?: string[]
  disallowedTools?: string[]
  sandbox?: unknown
  outputFormat?: unknown
  canUseTool?: CanUseTool
}

export const OPTION_KEYS = [
  'resume', 'sessionId', 'systemPrompt', 'permissionMode', 'mcpServers', 'cwd', 'env', 'allowedTools', 'disallowedTools',
  'sandbox', 'outputFormat', 'canUseTool',
] as const satisfies ReadonlyArray<keyof Options>

export interface Model {
  /** 実行を始める。kind=result はターンの結果、stream の終端はセッションの終了。 */
  query(input: { prompt: Prompt }): AsyncIterable<Message>
  /** 現在のターンを止める。継続入力の stream は終了させない。 */
  abort(): Promise<void>
}

export type Payload<T> = Omit<T, 'kind' | 'sessionId'>

export interface MessageWriter {
  user_message(body: Payload<UserMessageBody>): Promise<void>
  assistant_block(body: Payload<AssistantBlockBody>): Promise<void>
  tool_call(body: Payload<ToolCallBody>): Promise<void>
  tool_result(body: Payload<ToolResultBody>): Promise<void>
  task(body: Payload<TaskBody>): Promise<void>
  status(body: Payload<StatusBody>): Promise<void>
  context(body: Payload<ContextBody>): Promise<void>
  result(body: Payload<ResultBody>): Promise<void>
  notice(body: Payload<NoticeBody>): Promise<void>
}

export interface QueryContext {
  /** 実行先から得た実際の sessionId を渡す。Framework は sessionId を作らない。 */
  messages(sessionId: string): MessageWriter
}

export interface PluginImplementation {
  /** 戻り値の Promise の解決がセッションの終了（出力 stream の終端）。拒否は stream の失敗になる。 */
  query(input: { prompt: Prompt }, context: QueryContext): Promise<void>
  abort(): Promise<void>
}

export type ModelExport = (options: Options) => Model

/** defineModel が作った export の印。plugin に同梱された Framework の複製どうしでも同じ値になる。 */
const MODEL_EXPORT = Symbol.for('kuroco.framework.modelExport')
export const FRAMEWORK_VERSION = 1 as const

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const isKurocoError = (e: unknown): boolean => typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'KurocoError'

/** defineModel（作者用 Framework の実行時 import）で作られた export か。型だけの準拠は通さない。 */
export function isModelExport(v: unknown): v is ModelExport {
  return typeof v === 'function' && (v as unknown as Record<symbol, unknown>)[MODEL_EXPORT] === FRAMEWORK_VERSION
}

/** options の形を検査し、凍結した浅い複製を返す（呼び出し側の後からの変更・別の生成との共有を断つ）。 */
export function checkOptions(options: unknown): Options {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new KurocoError('unsupported', 'invalid_options', 'options must be an object')
  }
  for (const k of Object.keys(options)) {
    if (!(OPTION_KEYS as readonly string[]).includes(k)) throw new KurocoError('unsupported', 'invalid_options', `unknown option: ${k}`)
  }
  const o = options as Options
  if (o.canUseTool !== undefined && typeof o.canUseTool !== 'function') {
    throw new KurocoError('unsupported', 'invalid_options', 'canUseTool must be a function')
  }
  return Object.freeze({ ...o })
}

function checkPrompt(input: unknown): Prompt {
  const p = typeof input === 'object' && input !== null ? (input as { prompt?: unknown }).prompt : undefined
  if (typeof p === 'string') return p
  if (typeof p === 'object' && p !== null && typeof (p as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function') {
    return p as AsyncIterable<PromptInput>
  }
  throw new KurocoError('unsupported', 'invalid_request', 'query requires { prompt } as a string or an async iterable')
}

/**
 * 作者用の入口。named export を `export const x = defineModel((options) => ({ query, abort }))` の形で作る。
 * 共通 Model の生成、出力 stream の構築、順序と終端、message の形式検査を Framework が持つ。
 * create は利用側がモデルを選んだ時点で呼ばれる。実行は query で始まる。
 */
export function defineModel(create: (options: Options) => PluginImplementation): ModelExport {
  if (typeof create !== 'function') throw new KurocoError('contract', 'invalid_definition', 'defineModel requires a function')
  const modelExport = (options: Options): Model => {
    const bound = checkOptions(options)
    let impl: PluginImplementation
    try { impl = create(bound) } catch (e) {
      if (isKurocoError(e)) throw e
      throw new KurocoError('start', 'create_failed', errText(e), { cause: e })
    }
    if (typeof impl !== 'object' || impl === null || typeof impl.query !== 'function' || typeof impl.abort !== 'function') {
      throw new KurocoError('contract', 'invalid_implementation', 'the function passed to defineModel must return { query, abort }')
    }
    let active = false

    const query = (input: { prompt: Prompt }): AsyncIterable<Message> => {
      const prompt = checkPrompt(input)
      if (active) throw new KurocoError('run', 'query_active', 'a query is already running on this model instance')
      active = true
      const queue: Message[] = []
      const waiters: Array<() => void> = []
      let state: 'open' | 'ended' | 'failed' | 'closed' = 'open'
      let failure: unknown
      const wake = (): void => { for (const w of waiters.splice(0)) w() }

      const messages = (sessionId: string): MessageWriter => {
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw new KurocoError('contract', 'invalid_session_id', 'messages() requires the session id reported by the agent')
        }
        const out: Record<string, (body: unknown) => Promise<void>> = {}
        for (const kind of MESSAGE_KINDS) {
          out[kind] = async (body: unknown): Promise<void> => {
            if (state !== 'open') throw new KurocoError('run', 'stream_closed', 'the output stream is closed')
            const issues = validateMessagePayload(kind, body)
            if (issues.length > 0) {
              throw new KurocoError('contract', 'invalid_message', `${kind}: ${issues.map((i) => `${i.path}:${i.code}`).join(', ')}`)
            }
            queue.push(Object.freeze({ ...(body as object), kind, sessionId }) as Message)
            wake()
          }
        }
        return Object.freeze(out) as unknown as MessageWriter
      }

      const settle = (next: 'ended' | 'failed', err?: unknown): void => {
        if (state === 'open') { state = next; failure = err }
        active = false
        wake()
      }
      let run: Promise<void>
      try { run = Promise.resolve(impl.query({ prompt }, Object.freeze({ messages }))) } catch (e) { run = Promise.reject(e) }
      run.then(() => settle('ended'), (e: unknown) => settle('failed', e))

      const done = { done: true as const, value: undefined }
      const iterator: AsyncIterator<Message> = {
        async next(): Promise<IteratorResult<Message>> {
          for (;;) {
            if (state === 'closed') return done
            const m = queue.shift()
            if (m !== undefined) return { done: false, value: m }
            if (state === 'ended') { state = 'closed'; return done }
            if (state === 'failed') {
              state = 'closed'
              throw isKurocoError(failure) ? failure : new KurocoError('run', 'plugin_failed', errText(failure), { cause: failure })
            }
            await new Promise<void>((r) => { waiters.push(r) })
          }
        },
        /** 利用側が読むのをやめた。以後の書き込みは stream_closed。実行中なら現在のターンを止める。 */
        async return(): Promise<IteratorResult<Message>> {
          const running = state === 'open'
          state = 'closed'
          queue.length = 0
          wake()
          if (running) { try { await impl.abort() } catch { /* 読み手は既にいない */ } }
          return done
        },
      }
      let taken = false
      return {
        [Symbol.asyncIterator](): AsyncIterator<Message> {
          if (taken) throw new KurocoError('run', 'stream_taken', 'the output stream can be iterated only once')
          taken = true
          return iterator
        },
      }
    }

    const abort = async (): Promise<void> => {
      try { await impl.abort() } catch (e) {
        if (isKurocoError(e)) throw e
        throw new KurocoError('run', 'abort_failed', errText(e), { cause: e })
      }
    }
    return Object.freeze({ query, abort })
  }
  Object.defineProperty(modelExport, MODEL_EXPORT, { value: FRAMEWORK_VERSION })
  return modelExport
}
