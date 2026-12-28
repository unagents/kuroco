import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  AUTH_ERRORS, AUTH_EXPORT_NAME, AUTH_INTERACTION_KINDS, KurocoError, authError, isAuthExport, isObject,
  validateAuthInput, validateAuthInteractionRequest, validateAuthInteractionResponse, validateAuthStatus,
  type AgentAuthHandle, type AuthContext, type AuthErrorCode, type AuthExport, type AuthInput, type AuthInteraction, type AuthInteractionKind,
  type AuthInteractionRequest, type AuthInteractionResponse, type AuthSchema, type AuthSecret, type AuthStatus, type AuthStore,
} from '@kuroco/contract/dist/src/internal.js'

/**
 * 認証の runtime（#24）。契約は @kuroco/contract の auth.ts と docs/auth-contract.md。
 * - 保護 store: <baseDir>/.kuroco/auth/<agent>.json（dir 0700・file 0600）。agents.json・一般イベント・ログへは書かない。
 * - 試行: agent ごとに同時に 1 つ。終端はちょうど 1 回。取消・期限・失敗の時は保護 store を変更しない（書き込みは成功時にだけ確定する）。
 * - provider 固有の OAuth / CLI / GUI はここに無い。Plugin の auth export へ委譲する。
 */

const SECRET_MAX = 65536
const unavailable = (m: string): KurocoError => authError('auth_store_unavailable', m)
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)
const issuesOf = (v: { issues: ReadonlyArray<{ path: string; code: string }> }): string => v.issues.map((i) => `${i.path}:${i.code}`).join(', ')

export const authDirOf = (manifestPath: string): string => join(dirname(manifestPath), 'auth')
const storeFile = (manifestPath: string, agent: string): string => join(authDirOf(manifestPath), `${agent}.json`)

/** 保護 store を読む。配布元（source）が違う登録の秘密は返さない（同名の別 Plugin へ渡さない）。 */
export function readSecret(manifestPath: string, agent: string, source: string): AuthSecret | null {
  const file = storeFile(manifestPath, agent)
  let raw: string
  try {
    const st = lstatSync(file)
    if (!st.isFile()) throw unavailable('the protected auth store entry is not a regular file')
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) throw unavailable('the protected auth store entry is accessible by other users')
    raw = readFileSync(file, 'utf8')
  } catch (e) {
    if (e instanceof KurocoError) throw e
    if ((e as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null
    throw unavailable('the protected auth store could not be read')
  }
  let json: unknown
  try { json = JSON.parse(raw) } catch { throw unavailable('the protected auth store entry is not valid') }
  if (!isObject(json) || json['schemaVersion'] !== 1 || json['agent'] !== agent || typeof json['source'] !== 'string' || !isObject(json['secret'])) {
    throw unavailable('the protected auth store entry is not valid')
  }
  if (json['source'] !== source) return null
  return Object.freeze(json['secret']) as AuthSecret
}

/** 一時 file（0600）へ書き切ってから rename で置き換える。失敗の文面に中身を入れない。 */
export function writeSecret(manifestPath: string, agent: string, source: string, secret: AuthSecret): void {
  const dir = authDirOf(manifestPath)
  const file = storeFile(manifestPath, agent)
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') chmodSync(dir, 0o700)
    writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, agent, source, secret }) + String.fromCharCode(10), { mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  } catch {
    try { rmSync(tmp, { force: true }) } catch { /* 残っても読まれない */ }
    throw unavailable('the protected auth store could not be written')
  }
}

export function clearSecret(manifestPath: string, agent: string): void {
  try { rmSync(storeFile(manifestPath, agent), { force: true }) } catch { throw unavailable('the protected auth store could not be cleared') }
}

/** Plugin が渡した秘密を、JSON の object として複製する。 */
function copySecret(v: unknown): AuthSecret {
  let text: string | undefined
  try { text = isObject(v) ? JSON.stringify(v) : undefined } catch { text = undefined }
  if (text === undefined || text.length > SECRET_MAX) throw authError('auth_failed', 'the plugin tried to store a value that is not a JSON object of an accepted size')
  return Object.freeze(JSON.parse(text) as Record<string, unknown>)
}

/** Plugin・Host が投げた物を認証の失敗へ揃える。認証の失敗コード以外は、文面を引き継がない（秘密を含み得る）。 */
function normalize(e: unknown, fallback: string): KurocoError {
  if (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'KurocoError') {
    const code = (e as { code?: unknown }).code
    if (typeof code === 'string' && hasOwn(AUTH_ERRORS, code)) {
      if (e instanceof KurocoError) return e
      const m = (e as { message?: unknown }).message
      return authError(code as AuthErrorCode, typeof m === 'string' ? m.slice(0, 500) : code)
    }
  }
  return authError('auth_failed', fallback)
}

function checkStatus(v: unknown): AuthStatus {
  const s = validateAuthStatus(v)
  if (!s.ok) throw authError('auth_status_invalid', issuesOf(s))
  return Object.freeze({ ...s.value })
}

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null) { for (const x of Object.values(v)) deepFreeze(x); Object.freeze(v) }
  return v
}

interface HostSide { supports: readonly AuthInteractionKind[]; request?: (req: AuthInteractionRequest) => Promise<AuthInteractionResponse>; signal?: AbortSignal }
function checkInteraction(v: unknown): HostSide {
  if (v === undefined) return { supports: [] }
  const invalid = (): KurocoError => authError('auth_interaction_invalid', 'interaction must have supports (interaction kinds), request (a function) and an optional AbortSignal')
  if (typeof v !== 'object' || v === null) throw invalid()
  const i = v as Partial<AuthInteraction>
  const kinds: readonly string[] = AUTH_INTERACTION_KINDS
  if (!Array.isArray(i.supports) || !i.supports.every((k) => typeof k === 'string' && kinds.includes(k)) || typeof i.request !== 'function') throw invalid()
  const signal = i.signal
  if (signal !== undefined && (typeof signal !== 'object' || signal === null || typeof signal.aborted !== 'boolean' || typeof signal.addEventListener !== 'function')) throw invalid()
  const out: HostSide = { supports: [...i.supports], request: (req) => (i.request as AuthInteraction['request']).call(v, req) }
  if (signal !== undefined) out.signal = signal
  return out
}

export interface AuthResolved { source: string; schema: AuthSchema | null; load(): Promise<Record<string, unknown>> }
export interface AuthTarget {
  /** 試行の相関の key（配置先 + agent）。 */
  key: string
  name: string
  manifestPath: string
  timeoutMs: number
  /** 台帳を読み直す。未登録は unknown_agent。 */
  lookup(): AuthResolved
}

/**
 * import 済みの Plugin の auth export を取り出す。export が無ければ undefined。
 * export へ store は接続しない（module は agent 間で共有され得る）。保護 store の読み取りは、試行の context と、model instance ごとの束縛（bindModel）だけが持つ。
 */
export function authExportOf(mod: Record<string, unknown>, name: string): AuthExport | undefined {
  if (!hasOwn(mod, AUTH_EXPORT_NAME)) return undefined
  const exp = mod[AUTH_EXPORT_NAME]
  if (!isAuthExport(exp)) throw authError('auth_export_invalid', `${name}: the auth export was not created with defineAuth`)
  return exp
}

/** kuroco.agents[name].auth。attempts は SDK instance で 1 つ（handle を取り直しても並行試行を検出する）。 */
export function authHandle(t: AuthTarget, schema: AuthSchema | null, attempts: Map<string, symbol>): AgentAuthHandle {
  const declared = schema === null ? null : deepFreeze(JSON.parse(JSON.stringify(schema)) as AuthSchema)

  async function status(): Promise<AuthStatus> {
    const r = t.lookup()
    if (r.schema === null) return Object.freeze({ state: 'unsupported' as const })
    if (r.schema.methods.length === 0) return Object.freeze({ state: 'not_required' as const })
    const exp = authExportOf(await r.load(), t.name)
    if (exp === undefined) return Object.freeze({ state: 'unsupported' as const })
    let raw: AuthStatus
    try { raw = await exp.status({ agent: t.name, store: Object.freeze({ get: async () => readSecret(t.manifestPath, t.name, r.source) }) }) } catch (e) {
      throw normalize(e, 'the plugin failed to report the authentication status')
    }
    return checkStatus(raw)
  }

  async function authenticate(input: AuthInput, interaction?: AuthInteraction): Promise<AuthStatus> {
    // ここから attempts.set までは同期（await を挟まない）。並行する 2 つ目を確実に拒否する
    const r = t.lookup()
    if (r.schema === null) throw authError('auth_unsupported', `${t.name}: the plugin does not declare authentication`)
    if (r.schema.methods.length === 0) throw authError('auth_not_required', `${t.name}: the agent does not require authentication`)
    const v = validateAuthInput(r.schema, input)
    if (!v.ok) throw authError('auth_input_invalid', issuesOf(v))
    const host = checkInteraction(interaction)
    if (attempts.has(t.key)) throw authError('auth_attempt_conflict', `${t.name}: another authentication attempt is in progress`)
    const token = Symbol('attempt')
    attempts.set(t.key, token)

    const ac = new AbortController()
    let closed: KurocoError | undefined
    let fail: (e: KurocoError) => void = () => {}
    const terminal = new Promise<never>((_, reject) => { fail = reject })
    terminal.catch(() => {})
    /** 取消・期限による終端。最初の 1 回だけが効く。 */
    const close = (e: KurocoError): void => { if (closed !== undefined) return; closed = e; fail(e); ac.abort() }
    const ended = (): KurocoError | undefined => closed
    const expiresAt = Date.now() + t.timeoutMs
    const timer = setTimeout(() => { close(authError('auth_timeout', 'the authentication attempt timed out')) }, t.timeoutMs)
    const onAbort = (): void => { close(authError('auth_cancelled', 'the authentication attempt was cancelled')) }
    if (host.signal?.aborted === true) onAbort()
    else host.signal?.addEventListener('abort', onAbort, { once: true })

    // Plugin の書き込みは試行の中に留め、正常に終わった時だけ保護 store へ確定する
    let staged: { secret: AuthSecret | null } | undefined
    const store: AuthStore = Object.freeze({
      get: async () => (staged !== undefined ? staged.secret : readSecret(t.manifestPath, t.name, r.source)),
      set: async (s: AuthSecret) => { const e = ended(); if (e !== undefined) throw e; staged = { secret: copySecret(s) } },
      clear: async () => { const e = ended(); if (e !== undefined) throw e; staged = { secret: null } },
    })
    const ctx: AuthContext = Object.freeze({
      attemptId: randomUUID(), agent: t.name, signal: ac.signal, expiresAt, supports: Object.freeze([...host.supports]), store,
      interact: async (req: AuthInteractionRequest): Promise<AuthInteractionResponse> => {
        const before = ended()
        if (before !== undefined) throw before
        const q = validateAuthInteractionRequest(req)
        if (!q.ok) throw authError('auth_interaction_invalid', issuesOf(q))
        const request = host.request
        if (request === undefined || !host.supports.includes(q.value.kind)) throw authError('auth_interaction_unsupported', `the host does not support the ${q.value.kind} interaction`)
        const answer = (async () => request(Object.freeze({ ...q.value })))()
        answer.catch(() => {})
        let res: AuthInteractionResponse
        try { res = await Promise.race([answer, terminal]) } catch (e) { throw ended() ?? normalize(e, 'the host failed to handle the interaction') }
        // 終端の後に届いた応答は捨てる
        const after = ended()
        if (after !== undefined) throw after
        const a = validateAuthInteractionResponse(q.value, res)
        if (!a.ok) throw authError('auth_interaction_invalid', issuesOf(a))
        return a.value
      },
    })

    let ok = false
    try {
      const first = ended()
      if (first !== undefined) throw first
      const loading = r.load()
      loading.catch(() => {})
      const mod = await Promise.race([loading, terminal])
      const exp = authExportOf(mod, t.name)
      if (exp === undefined) throw authError('auth_unsupported', `${t.name}: the plugin has no auth export`)
      const work = (async () => exp.authenticate(v.value, ctx))()
      work.catch(() => {})
      let raw: AuthStatus
      try { raw = await Promise.race([work, terminal]) } catch (e) { throw ended() ?? normalize(e, 'the plugin failed to authenticate') }
      const late = ended()
      if (late !== undefined) throw late
      const result = checkStatus(raw)
      const commit = staged as { secret: AuthSecret | null } | undefined
      if (commit !== undefined) {
        if (commit.secret === null) clearSecret(t.manifestPath, t.name)
        else writeSecret(t.manifestPath, t.name, r.source, commit.secret)
      }
      ok = true
      return result
    } finally {
      clearTimeout(timer)
      host.signal?.removeEventListener('abort', onAbort)
      // 終わった試行の store・対話は使えない。失敗の時は Plugin が起こした process・待ち受けを signal で止めさせる
      if (closed === undefined) closed = authError('auth_failed', 'the authentication attempt has already ended')
      if (!ok) ac.abort()
      if (attempts.get(t.key) === token) attempts.delete(t.key)
    }
  }

  return Object.freeze({ schema: declared, status, authenticate })
}
