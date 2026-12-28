import { randomUUID } from 'node:crypto'
import {
  AUTH_INTERACTION_KINDS, KurocoError, authError, isObject, validateAuthInteractionResponse,
  type AgentAuthHandle, type AuthInput, type AuthInteraction, type AuthInteractionKind, type AuthInteractionRequest, type AuthInteractionResponse, type AuthStatus,
} from '@kuroco/contract/dist/src/internal.js'
import { AUTH_APP_HTML } from './mcp-app-html.js'

/**
 * 認証の共通 MCP App adapter（#24）。
 * - 独立した MCP server ではない。Host（Bantou / CodeGraph など）が自分の MCP server へ、ここの tools / resources / callTool / readResource を載せる。
 * - UI は Kuroco が持つ 1 枚の HTML（ui://kuroco/auth）だけ。Plugin は HTML を出さない。画面は配布 manifest の宣言（AuthSchema）と対話要求から組み立てる。
 * - 秘密の入力は app 専用の tool（visibility: app）の引数でだけ受け、結果・文面へは返さない。model から見える tool は状態の照会だけ。
 * - 認証そのものは kuroco.agents[name].auth へ委譲する（試行の管理・検査・保護保存は runtime の auth.ts）。
 */

export const AUTH_APP_RESOURCE_URI = 'ui://kuroco/auth'
export const AUTH_APP_MIME_TYPE = 'text/html;profile=mcp-app'
export const AUTH_APP_TOOLS = Object.freeze({
  status: 'kuroco_auth_status',
  start: 'kuroco_auth_start',
  respond: 'kuroco_auth_respond',
  cancel: 'kuroco_auth_cancel',
} as const)

export interface McpToolDefinition { name: string; description: string; inputSchema: Record<string, unknown>; _meta: Record<string, unknown> }
/**
 * tool の結果。経路を 2 つに分ける。
 * - content / structuredContent: model と ledger へ渡してよい通常応答。agent 名・状態・対話の種類・失敗 code だけ。
 * - _meta[AUTH_APP_HOST_VIEW_META_KEY]: Host の画面にだけ渡す表示用の値（認可 URL・device code・detail・失敗の文面・宣言）。model と ledger へ渡さない。
 */
export interface McpToolResult { content: Array<{ type: 'text'; text: string }>; structuredContent: Record<string, unknown>; _meta?: Record<string, unknown>; isError?: boolean }
export interface McpResourceDefinition { uri: string; name: string; mimeType: string }
export interface McpResourceContents { contents: Array<{ uri: string; mimeType: string; text: string }> }

export interface AuthMcpApp {
  readonly tools: readonly McpToolDefinition[]
  readonly resources: readonly McpResourceDefinition[]
  callTool(name: string, args?: unknown): Promise<McpToolResult>
  readResource(uri: string): McpResourceContents
  /** 進行中の試行をすべて取り消す（Host の終了時）。 */
  close(): Promise<void>
}
/** kuroco（static な入口）をそのまま渡せる。 */
export interface AuthMcpAppSource { readonly agents: Readonly<Record<string, { readonly auth: AgentAuthHandle }>> }
export interface AuthMcpAppOptions {
  /** Host の画面が実行できる対話の種類。省くと 5 種類すべて。 */
  supports?: readonly AuthInteractionKind[]
}

interface ErrorView { code: string; category: string; message: string }
interface Pending { requestId: string; request: AuthInteractionRequest; resolve(r: AuthInteractionResponse): void }
interface Session { attemptId: string; agent: string; ac: AbortController; pending: Pending | undefined; end: { status: AuthStatus } | { error: ErrorView } | undefined; wake: Array<() => void> }

const bad = (message: string): KurocoError => new KurocoError('contract', 'invalid_arguments', message)
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)

/** 失敗を code / 分類 / 文面へ揃える。Kuroco の失敗以外は文面を引き継がない。 */
function errorView(e: unknown): ErrorView {
  if (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'KurocoError') {
    const code = (e as { code?: unknown }).code
    const category = (e as { category?: unknown }).category
    const message = (e as { message?: unknown }).message
    if (typeof code === 'string') return { code, category: typeof category === 'string' ? category : 'run', message: typeof message === 'string' ? message.slice(0, 500) : code }
  }
  return { code: 'internal', category: 'run', message: 'the authentication adapter failed' }
}

function argsOf(v: unknown, allowed: readonly string[]): Record<string, unknown> {
  const o = v === undefined || v === null ? {} : v
  if (!isObject(o)) throw bad('arguments must be an object')
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw bad(`unknown argument ${k}`)
  return o as Record<string, unknown>
}
function str(o: Record<string, unknown>, k: string): string {
  const v = o[k]
  if (typeof v !== 'string' || v.length === 0 || v.length > 200) throw bad(`${k} must be a non-empty string`)
  return v
}

/** Host の画面にだけ渡す表示用の値を載せる _meta の key。 */
export const AUTH_APP_HOST_VIEW_META_KEY = 'kuroco/auth/view'

/** 短い文字列の項目だけを写す（それ以外の項目・型は落とす）。 */
function pick(v: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (!isObject(v)) return undefined
  const o = v as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of keys) { const x = o[k]; if (typeof x === 'string' && x.length > 0 && x.length <= 200) out[k] = x }
  return out
}
function kindOf(v: unknown): Record<string, unknown> | undefined {
  const o = pick(v, ['kind'])
  if (o === undefined) return undefined
  const kinds: readonly string[] = AUTH_INTERACTION_KINDS
  return typeof o['kind'] === 'string' && kinds.includes(o['kind']) ? o : {}
}
/** 表示用の値から、model へ渡してよい項目（agent 名・状態・対話の種類・失敗 code）だけを写す。許可した項目以外は写さない。 */
function modelView(view: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = pick(view, ['agent', 'state']) ?? {}
  const request = kindOf(view['request'])
  if (request !== undefined) out['request'] = request
  const status = pick(view['status'], ['state'])
  if (status !== undefined) out['status'] = status
  const error = pick(view['error'], ['code', 'category'])
  if (error !== undefined) out['error'] = error
  const agents = view['agents']
  if (Array.isArray(agents)) {
    out['agents'] = agents.map((a: unknown) => {
      const o: Record<string, unknown> = pick(a, ['name']) ?? {}
      const src: Record<string, unknown> = isObject(a) ? (a as Record<string, unknown>) : {}
      const s = pick(src['status'], ['state'])
      if (s !== undefined) o['status'] = s
      const e = pick(src['error'], ['code', 'category'])
      if (e !== undefined) o['error'] = e
      return o
    })
  }
  const supports = view['supports']
  if (Array.isArray(supports)) out['supports'] = supports.filter((k: unknown) => typeof k === 'string')
  return out
}

/** Host の画面へ渡す表示用の値を取り出す。model と ledger へ渡さない。 */
export function authAppHostView(result: McpToolResult): Record<string, unknown> {
  const meta = result._meta
  const v = meta === undefined ? undefined : meta[AUTH_APP_HOST_VIEW_META_KEY]
  return isObject(v) ? (v as Record<string, unknown>) : {}
}
/** model と ledger へ渡してよい結果（表示用の _meta を落とした物）。 */
export function authAppModelResult(result: McpToolResult): { content: Array<{ type: 'text'; text: string }>; structuredContent: Record<string, unknown>; isError?: boolean } {
  const out: { content: Array<{ type: 'text'; text: string }>; structuredContent: Record<string, unknown>; isError?: boolean } = { content: result.content.map((c) => ({ type: 'text', text: c.text })), structuredContent: result.structuredContent }
  if (result.isError === true) out.isError = true
  return out
}
/** ledger へ記録してよい引数。秘密を含み得る values と response の中身を落とし、識別子と対話の種類だけを残す。 */
export function authAppLedgerArguments(name: string, args: unknown): Record<string, unknown> {
  const keys = name === AUTH_APP_TOOLS.start ? ['agent', 'method'] : name === AUTH_APP_TOOLS.status ? ['agent'] : name === AUTH_APP_TOOLS.respond ? ['attemptId', 'requestId'] : name === AUTH_APP_TOOLS.cancel ? ['attemptId'] : []
  const out: Record<string, unknown> = pick(args, keys) ?? {}
  if (name === AUTH_APP_TOOLS.respond && isObject(args)) {
    const r = kindOf((args as Record<string, unknown>)['response'])
    if (r !== undefined) out['response'] = r
  }
  return out
}

const UI_ALL = Object.freeze({ resourceUri: AUTH_APP_RESOURCE_URI, visibility: Object.freeze(['model', 'app']) })
const UI_APP = Object.freeze({ resourceUri: AUTH_APP_RESOURCE_URI, visibility: Object.freeze(['app']) })
const STR = Object.freeze({ type: 'string', minLength: 1, maxLength: 200 })

const TOOLS: readonly McpToolDefinition[] = Object.freeze([
  {
    name: AUTH_APP_TOOLS.status,
    description: 'Show the authentication declaration and status of registered Kuroco agents and open the common authentication screen. Returns no secrets.',
    inputSchema: { type: 'object', properties: { agent: STR }, additionalProperties: false },
    _meta: { ui: UI_ALL, 'ui/resourceUri': AUTH_APP_RESOURCE_URI },
  },
  {
    name: AUTH_APP_TOOLS.start,
    description: 'App only. Start an authentication attempt for one agent with one declared method.',
    inputSchema: { type: 'object', properties: { agent: STR, method: STR, values: { type: 'object' } }, required: ['agent', 'method'], additionalProperties: false },
    _meta: { ui: UI_APP },
  },
  {
    name: AUTH_APP_TOOLS.respond,
    description: 'App only. Answer the current interaction request of an authentication attempt.',
    inputSchema: { type: 'object', properties: { attemptId: STR, requestId: STR, response: { type: 'object' } }, required: ['attemptId', 'requestId', 'response'], additionalProperties: false },
    _meta: { ui: UI_APP },
  },
  {
    name: AUTH_APP_TOOLS.cancel,
    description: 'App only. Cancel an authentication attempt.',
    inputSchema: { type: 'object', properties: { attemptId: STR }, required: ['attemptId'], additionalProperties: false },
    _meta: { ui: UI_APP },
  },
].map((t) => Object.freeze(t)))

const RESOURCES: readonly McpResourceDefinition[] = Object.freeze([Object.freeze({ uri: AUTH_APP_RESOURCE_URI, name: 'Kuroco authentication', mimeType: AUTH_APP_MIME_TYPE })])

export function createAuthMcpApp(source: AuthMcpAppSource, options?: AuthMcpAppOptions): AuthMcpApp {
  const kinds: readonly string[] = AUTH_INTERACTION_KINDS
  const given = options?.supports
  if (given !== undefined && (!Array.isArray(given) || !given.every((k) => typeof k === 'string' && kinds.includes(k)))) throw bad('supports must be a list of interaction kinds')
  const supports: readonly AuthInteractionKind[] = Object.freeze([...(given ?? AUTH_INTERACTION_KINDS)])
  /** 試行は attemptId で引く。応答は、その試行のその要求（requestId）にだけ届ける。 */
  const sessions = new Map<string, Session>()

  function handleOf(agent: string): AgentAuthHandle {
    const agents = source.agents
    const info = hasOwn(agents, agent) ? agents[agent] : undefined
    if (info === undefined) throw new KurocoError('contract', 'unknown_agent', `agent ${agent} is not registered`)
    return info.auth
  }
  const changed = (s: Session): Promise<void> => new Promise<void>((resolve) => { s.wake.push(resolve) })
  const notify = (s: Session): void => { for (const w of s.wake.splice(0)) w() }

  /** 試行の今の状態。終端を返したら、その試行は捨てる（以後の応答は拒否する）。 */
  function deliver(s: Session): Record<string, unknown> {
    const base = { attemptId: s.attemptId, agent: s.agent }
    const end = s.end
    if (end !== undefined) {
      sessions.delete(s.attemptId)
      return 'status' in end ? { ...base, state: 'done', status: end.status } : { ...base, state: 'failed', error: end.error }
    }
    const p = s.pending
    if (p !== undefined) return { ...base, state: 'interaction', requestId: p.requestId, request: p.request }
    return { ...base, state: 'pending' }
  }
  async function settle(s: Session): Promise<Record<string, unknown>> {
    while (s.end === undefined && s.pending === undefined) await changed(s)
    return deliver(s)
  }
  const textOf = (v: Record<string, unknown>): string => {
    const head = `kuroco auth ${String(v['agent'])}`
    if (v['state'] === 'interaction') return `${head}: interaction ${(v['request'] as AuthInteractionRequest).kind}`
    if (v['state'] === 'failed') return `${head}: failed ${(v['error'] as ErrorView).code}`
    if (v['state'] === 'done') return `${head}: ${(v['status'] as AuthStatus).state}`
    return `${head}: pending`
  }
  /** 表示用の値は _meta へだけ載せ、通常応答（content / structuredContent）は許可した項目だけにする。 */
  const ok = (text: string, hostView: Record<string, unknown>): McpToolResult => ({ content: [{ type: 'text', text }], structuredContent: modelView(hostView), _meta: { [AUTH_APP_HOST_VIEW_META_KEY]: hostView } })

  async function status(args: unknown): Promise<McpToolResult> {
    const o = argsOf(args, ['agent'])
    const names = o['agent'] === undefined ? Object.keys(source.agents) : [str(o, 'agent')]
    const agents: Array<Record<string, unknown>> = []
    for (const name of names) {
      const handle = handleOf(name)
      try { agents.push({ name, schema: handle.schema, status: await handle.status() }) } catch (e) { agents.push({ name, schema: handle.schema, error: errorView(e) }) }
    }
    const text = agents.map((a) => `${String(a['name'])}=${a['status'] !== undefined ? (a['status'] as AuthStatus).state : `failed ${(a['error'] as ErrorView).code}`}`).join(', ')
    return ok(`kuroco auth: ${text.length === 0 ? 'no agents' : text}`, { agents, supports: [...supports] })
  }

  async function start(args: unknown): Promise<McpToolResult> {
    const o = argsOf(args, ['agent', 'method', 'values'])
    const agent = str(o, 'agent')
    const input: Record<string, unknown> = { method: str(o, 'method') }
    if (o['values'] !== undefined) input['values'] = o['values']
    const handle = handleOf(agent)
    const s: Session = { attemptId: randomUUID(), agent, ac: new AbortController(), pending: undefined, end: undefined, wake: [] }
    const interaction: AuthInteraction = {
      supports,
      signal: s.ac.signal,
      request: (request) => new Promise<AuthInteractionResponse>((resolve) => { s.pending = { requestId: randomUUID(), request, resolve }; notify(s) }),
    }
    sessions.set(s.attemptId, s)
    // 入力の検査・並行試行の拒否・期限・保護保存は runtime が行う。ここは対話の中継だけ
    void (async () => handle.authenticate(input as unknown as AuthInput, interaction))().then(
      (st) => { s.end = { status: st } },
      (e: unknown) => { s.end = { error: errorView(e) } },
    ).then(() => { s.pending = undefined; notify(s) })
    const view = await settle(s)
    return ok(textOf(view), view)
  }

  async function respond(args: unknown): Promise<McpToolResult> {
    const o = argsOf(args, ['attemptId', 'requestId', 'response'])
    const s = sessions.get(str(o, 'attemptId'))
    if (s === undefined) throw authError('auth_interaction_invalid', 'the authentication attempt is unknown or has already ended')
    if (s.end === undefined) {
      const p = s.pending
      if (p === undefined || p.requestId !== str(o, 'requestId')) throw authError('auth_interaction_invalid', 'the response does not match the current request of this attempt')
      // 契約に合わない応答は試行へ渡さない（試行は続き、画面は答え直せる）。issue は path と code だけで、値を含まない
      const v = validateAuthInteractionResponse(p.request, o['response'])
      if (!v.ok) throw authError('auth_interaction_invalid', v.issues.map((i) => `${i.path}:${i.code}`).join(', '))
      s.pending = undefined
      p.resolve(v.value)
    }
    const view = await settle(s)
    return ok(textOf(view), view)
  }

  async function cancel(args: unknown): Promise<McpToolResult> {
    const o = argsOf(args, ['attemptId'])
    const s = sessions.get(str(o, 'attemptId'))
    if (s === undefined) throw authError('auth_interaction_invalid', 'the authentication attempt is unknown or has already ended')
    s.ac.abort()
    while (s.end === undefined) await changed(s)
    const view = deliver(s)
    return ok(textOf(view), view)
  }

  return Object.freeze({
    tools: TOOLS,
    resources: RESOURCES,
    async callTool(name: string, args?: unknown): Promise<McpToolResult> {
      try {
        if (name === AUTH_APP_TOOLS.status) return await status(args)
        if (name === AUTH_APP_TOOLS.start) return await start(args)
        if (name === AUTH_APP_TOOLS.respond) return await respond(args)
        if (name === AUTH_APP_TOOLS.cancel) return await cancel(args)
        throw new KurocoError('contract', 'unknown_tool', 'the tool is not part of the Kuroco authentication adapter')
      } catch (e) {
        const error = errorView(e)
        // model から見えるのは code と分類だけ。文面（Plugin 由来を含み得る）は表示用の _meta へだけ載せる
        return { isError: true, content: [{ type: 'text', text: `kuroco auth: failed ${error.code}` }], structuredContent: modelView({ error }), _meta: { [AUTH_APP_HOST_VIEW_META_KEY]: { error } } }
      }
    },
    readResource(uri: string): McpResourceContents {
      if (uri !== AUTH_APP_RESOURCE_URI) throw new KurocoError('contract', 'unknown_resource', 'the resource is not part of the Kuroco authentication adapter')
      return { contents: [{ uri: AUTH_APP_RESOURCE_URI, mimeType: AUTH_APP_MIME_TYPE, text: AUTH_APP_HTML }] }
    },
    async close(): Promise<void> {
      const open = [...sessions.values()]
      for (const s of open) s.ac.abort()
      for (const s of open) { while (s.end === undefined) await changed(s); sessions.delete(s.attemptId) }
    },
  })
}
