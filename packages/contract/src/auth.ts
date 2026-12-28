import { KurocoError, type FailureCategory } from './errors.js'
import { IssueCollector, isObject, join, rejectUnknownKeys, reqArray, reqBoolean, reqObject, reqString, type JsonObject, type Validation } from './result.js'
import { PLUGIN_ID_PATTERN, SETTING_KEY_PATTERN } from './paths.js'

/**
 * 認証の共通契約（#23）。正本は docs/auth-contract.md。
 * - 宣言（AuthSchema）は配布 manifest に置く。実行時に得る URL・code・秘密値は宣言に置けない（未知の欄として拒否する）。
 * - 利用側は AgentAuthHandle（schema / status / authenticate）だけを使う。
 * - Plugin は defineAuth で作った named export `auth` を出す。個別の検証・OAuth・CLI ログインは Plugin の中に閉じる。
 * - 秘密は AuthStatus・失敗の文面・検査の issue に載せない。
 */

/** Plugin の入口が認証の実装を出す named export の名前。auth を宣言したエージェントは、この名前をモデルの key に使えない。 */
export const AUTH_EXPORT_NAME = 'auth'

export const AUTH_METHOD_TYPES = ['form', 'oauth', 'deviceCode'] as const
export type AuthMethodType = (typeof AUTH_METHOD_TYPES)[number]

export const AUTH_FIELD_TYPES = ['string', 'number', 'boolean'] as const
export type AuthFieldType = (typeof AUTH_FIELD_TYPES)[number]
export type AuthValue = string | number | boolean

export interface AuthFormField {
  /** 入力値の key。[A-Za-z][A-Za-z0-9_]{0,63}。 */
  key: string
  label: string
  type: AuthFieldType
  required: boolean
  /** true の値は秘密入力として扱う（表示を伏せ、model・ログ・一般イベントへ出さない）。type は string だけ。 */
  secret: boolean
  description?: string
}

/** 認証方式の宣言。oauth / deviceCode は方式の存在だけを宣言し、URL・code・client の値は実行時に Plugin が出す。 */
export type AuthMethod =
  | { type: 'form'; id: string; label: string; fields: AuthFormField[] }
  | { type: 'oauth'; id: string; label: string }
  | { type: 'deviceCode'; id: string; label: string }

/** methods が空 = 認証不要。宣言そのものが無い（AgentAuthHandle.schema が null）= 認証の契約に未対応の Plugin。 */
export interface AuthSchema { methods: AuthMethod[] }

export const AUTH_STATES = [
  'unsupported', // Plugin が認証の契約に未対応（宣言なし）
  'not_required', // 認証不要（methods が空）
  'unconfigured', // 未設定
  'authenticated', // 有効
  'expired', // 期限切れ
  'invalid', // 無効（拒否された・取り消された）
] as const
export type AuthState = (typeof AUTH_STATES)[number]

/** 認証の状態。秘密を含めない。未知の欄は拒否する。 */
export interface AuthStatus {
  state: AuthState
  /** 対象の方式の id。authenticated / expired / invalid の時だけ。 */
  method?: string
  /** 期限（UTC の ISO 8601、末尾 Z）。authenticated / expired の時だけ。不明なら省く。 */
  expiresAt?: string
  /** 利用者へ見せてよい非機密の説明。500 文字まで。 */
  detail?: string
}

/** 認証の開始の入力。form は values が要る。oauth / deviceCode は values を持たない。 */
export interface AuthInput {
  method: string
  values?: Record<string, AuthValue>
}

export const AUTH_INTERACTION_KINDS = ['openLink', 'callback', 'code', 'deviceCode', 'secret'] as const
export type AuthInteractionKind = (typeof AUTH_INTERACTION_KINDS)[number]

/**
 * Plugin から Host への対話要求。操作の要否は Plugin が決め、Host は supports に挙げた種類だけを実行する。
 * - openLink: 利用者のブラウザで URL を開く。
 * - callback: Plugin（が所有する CLI / SDK）が承認 callback を待っている事の通知。受信そのものは Plugin 側が行う。
 * - code: 利用者が認可 code を入力する（callback に到達できない時の代替）。
 * - deviceCode: user code と確認先 URL を表示する。
 * - secret: 秘密入力を求める。
 */
export type AuthInteractionRequest =
  | { kind: 'openLink'; url: string }
  | { kind: 'callback'; expiresAt?: string }
  | { kind: 'code'; label?: string }
  | { kind: 'deviceCode'; userCode: string; verificationUri: string; verificationUriComplete?: string; expiresAt?: string }
  | { kind: 'secret'; fields: AuthFormField[] }

export type AuthInteractionResponse =
  | { kind: 'openLink'; opened: boolean }
  /** reachable=false: Host から見て callback に到達できない（別端末など）。Plugin は code へ切り替えるか、明示して失敗する。 */
  | { kind: 'callback'; reachable: boolean }
  | { kind: 'code'; code: string }
  | { kind: 'deviceCode'; shown: boolean }
  | { kind: 'secret'; values: Record<string, AuthValue> }

/** 利用側（Host）が authenticate へ渡す対話の窓口。省くと、対話の要る方式は auth_interaction_unsupported で失敗する。 */
export interface AuthInteraction {
  readonly supports: readonly AuthInteractionKind[]
  request(req: AuthInteractionRequest): Promise<AuthInteractionResponse>
  /** 取消。abort すると、その試行は auth_cancelled で 1 回だけ終わる。 */
  readonly signal?: AbortSignal
}

/** 利用側の公開 I/F（kuroco.agents[name].auth）。認証のための最上位メソッドは足さない。 */
export interface AgentAuthHandle {
  /** 配布 manifest の宣言。import せずに読める。null = Plugin が未対応。 */
  readonly schema: AuthSchema | null
  status(): Promise<AuthStatus>
  /** 通常の結末（authenticated / invalid など）は AuthStatus で返す。取消・期限・未対応・並行試行は KurocoError で拒否する。 */
  authenticate(input: AuthInput, interaction?: AuthInteraction): Promise<AuthStatus>
}

/** 保護保存する認証結果。中身は Plugin が決める JSON の object。Kuroco は解釈しない。 */
export type AuthSecret = { readonly [key: string]: unknown }
export interface AuthStoreReader { get(): Promise<AuthSecret | null> }
export interface AuthStore extends AuthStoreReader {
  set(secret: AuthSecret): Promise<void>
  clear(): Promise<void>
}

export interface AuthStatusContext {
  readonly agent: string
  readonly store: AuthStoreReader
}

/** 1 回の認証試行。試行は agent ごとに同時に 1 つで、終端はちょうど 1 回。 */
export interface AuthContext {
  readonly attemptId: string
  readonly agent: string
  /** 取消と期限で abort される。Plugin は起動した process・待ち受けをここで止める。 */
  readonly signal: AbortSignal
  /** 試行の期限（epoch ms）。 */
  readonly expiresAt: number
  /** Host が実行できる対話の種類。interaction が無ければ空。 */
  readonly supports: readonly AuthInteractionKind[]
  /** 対話要求。Host が未対応の種類は auth_interaction_unsupported で拒否される。要求と応答は Kuroco が検査する。 */
  interact(req: AuthInteractionRequest): Promise<AuthInteractionResponse>
  /** この agent 専用の保護 store。既存 CLI の正規の保存先を使う Plugin は、ここへ秘密を複製しない。 */
  readonly store: AuthStore
}

/** Plugin の実装。CLI spawn 型も TS / SDK 型も同じ形で書く。 */
export interface AuthImplementation {
  status(ctx: AuthStatusContext): Promise<AuthStatus>
  authenticate(input: AuthInput, ctx: AuthContext): Promise<AuthStatus>
}

/** defineAuth が作る named export。credential は query 実行時に Plugin 自身が保護 store を読むための参照。 */
export interface AuthExport extends AuthImplementation {
  credential(): Promise<AuthSecret | null>
}

/** 認証の失敗コードと失敗分類の対応。新しい失敗分類は足さない。 */
export const AUTH_ERRORS = {
  auth_unsupported: 'unsupported', // Plugin が未対応（宣言なし・export なし）
  auth_not_required: 'unsupported', // 認証不要のエージェントへの authenticate
  auth_interaction_unsupported: 'unsupported', // Host がその対話に未対応、または interaction なし
  auth_callback_unreachable: 'unsupported', // callback に到達できず、代替も無い
  auth_store_unavailable: 'unsupported', // 保護 store が接続されていない
  auth_input_invalid: 'contract', // 入力が schema に合わない
  auth_interaction_invalid: 'contract', // 対話の要求・応答が契約に合わない
  auth_status_invalid: 'contract', // Plugin が返した状態が契約に合わない
  auth_export_invalid: 'contract', // defineAuth を通していない export
  auth_attempt_conflict: 'start', // 同じ agent の試行が進行中
  auth_failed: 'run', // Plugin の認証処理の失敗（非機密の文面だけ）
  auth_timeout: 'run', // 試行の期限切れ
  auth_cancelled: 'aborted', // 取消
} as const satisfies Record<string, FailureCategory>
export type AuthErrorCode = keyof typeof AUTH_ERRORS

/** 認証の失敗を作る。message に秘密・URL・code を入れない。 */
export function authError(code: AuthErrorCode, message: string, options?: { cause?: unknown }): KurocoError {
  return new KurocoError(AUTH_ERRORS[code], code, message, options)
}

const RESERVED = ['then', '__proto__', 'constructor', 'prototype']
const LABEL_MAX = 128
const TEXT_MAX = 500
const VALUE_MAX = 16384
const MAX_METHODS = 16
const MAX_FIELDS = 32
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/

function hasControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 32) return true
  return false
}
const isOneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === 'string' && (list as readonly string[]).includes(v)
const isTimestamp = (v: unknown): v is string => typeof v === 'string' && TIMESTAMP.test(v) && !Number.isNaN(Date.parse(v))

/** 利用者のブラウザで開いてよい URL か。https（userinfo なし）か、loopback の http だけ。 */
function isOpenableUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 4096) return false
  let u: URL
  try { u = new URL(v) } catch { return false }
  if (u.username !== '' || u.password !== '') return false
  if (u.protocol === 'https:') return true
  return u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
}

function checkLabel(c: IssueCollector, path: string, o: JsonObject): string | undefined {
  const v = reqString(c, path, o, 'label')
  if (v === undefined) return undefined
  if (v.length > LABEL_MAX || v !== v.trim() || hasControl(v)) { c.add(join(path, 'label'), 'invalid_label', 'label must be trimmed text of at most 128 characters'); return undefined }
  return v
}

function optText(c: IssueCollector, path: string, o: JsonObject, key: string): string | undefined {
  const v = o[key]
  if (v === undefined) return undefined
  if (typeof v !== 'string') { c.add(join(path, key), 'type', `${key} must be a string`); return undefined }
  if (v.length > TEXT_MAX) { c.add(join(path, key), 'too_long', `${key} must be at most ${TEXT_MAX} characters`); return undefined }
  return v
}

function checkFieldList(c: IssueCollector, path: string, o: JsonObject): AuthFormField[] | undefined {
  const before = c.issues.length
  const raw = reqArray(c, path, o, 'fields')
  if (raw === undefined) return undefined
  const base = join(path, 'fields')
  if (raw.length === 0) c.add(base, 'empty', 'fields must not be empty')
  if (raw.length > MAX_FIELDS) c.add(base, 'too_many', `fields must have at most ${MAX_FIELDS} entries`)
  const out: AuthFormField[] = []
  const seen = new Set<string>()
  for (const [i, f] of raw.entries()) {
    const p = join(base, i)
    if (!isObject(f)) { c.add(p, 'type', 'field must be an object'); continue }
    rejectUnknownKeys(c, p, f, ['key', 'label', 'type', 'required', 'secret', 'description'])
    const key = reqString(c, p, f, 'key')
    if (key !== undefined) {
      if (!SETTING_KEY_PATTERN.test(key) || RESERVED.includes(key)) c.add(join(p, 'key'), 'invalid_key', 'key must match [A-Za-z][A-Za-z0-9_]{0,63} and not be reserved')
      else if (seen.has(key)) c.add(join(p, 'key'), 'duplicate', `duplicate field key: ${key}`)
      else seen.add(key)
    }
    const label = checkLabel(c, p, f)
    const type = f['type']
    if (!isOneOf(AUTH_FIELD_TYPES, type)) c.add(join(p, 'type'), 'enum', `type must be one of ${AUTH_FIELD_TYPES.join('|')}`)
    const required = reqBoolean(c, p, f, 'required')
    const secret = reqBoolean(c, p, f, 'secret')
    if (secret === true && type !== 'string') c.add(join(p, 'secret'), 'secret_type', 'a secret field must have type string')
    const description = optText(c, p, f, 'description')
    if (key === undefined || label === undefined || !isOneOf(AUTH_FIELD_TYPES, type) || required === undefined || secret === undefined) continue
    out.push(description === undefined ? { key, label, type, required, secret } : { key, label, type, required, secret, description })
  }
  return c.issues.length > before ? undefined : out
}

/** 宣言 schema の検査（配布 manifest の agents.<name>.auth と共通）。問題があれば c に足して undefined を返す。 */
export function checkAuthSchema(c: IssueCollector, path: string, v: unknown): AuthSchema | undefined {
  const before = c.issues.length
  if (!isObject(v)) { c.add(path, 'type', 'auth must be an object'); return undefined }
  rejectUnknownKeys(c, path, v, ['methods'])
  const raw = reqArray(c, path, v, 'methods')
  const base = join(path, 'methods')
  if (raw !== undefined && raw.length > MAX_METHODS) c.add(base, 'too_many', `methods must have at most ${MAX_METHODS} entries`)
  const methods: AuthMethod[] = []
  const seen = new Set<string>()
  for (const [i, m] of (raw ?? []).entries()) {
    const p = join(base, i)
    if (!isObject(m)) { c.add(p, 'type', 'method must be an object'); continue }
    const type = m['type']
    if (!isOneOf(AUTH_METHOD_TYPES, type)) { c.add(join(p, 'type'), 'enum', `type must be one of ${AUTH_METHOD_TYPES.join('|')}`); continue }
    // oauth / deviceCode に URL・code・client の値を置けない（実行時に Plugin が出す）
    rejectUnknownKeys(c, p, m, type === 'form' ? ['type', 'id', 'label', 'fields'] : ['type', 'id', 'label'])
    const id = reqString(c, p, m, 'id')
    if (id !== undefined) {
      if (!PLUGIN_ID_PATTERN.test(id) || RESERVED.includes(id)) c.add(join(p, 'id'), 'invalid_id', 'id must match [a-z0-9][a-z0-9._-]{0,63} and not be reserved')
      else if (seen.has(id)) c.add(join(p, 'id'), 'duplicate', `duplicate method id: ${id}`)
      else seen.add(id)
    }
    const label = checkLabel(c, p, m)
    if (type === 'form') {
      const fields = checkFieldList(c, p, m)
      if (id !== undefined && label !== undefined && fields !== undefined) methods.push({ type, id, label, fields })
    } else if (id !== undefined && label !== undefined) methods.push({ type, id, label })
  }
  return c.issues.length > before ? undefined : { methods }
}

export function validateAuthSchema(v: unknown): Validation<AuthSchema> {
  const c = new IssueCollector()
  const schema = checkAuthSchema(c, '', v)
  return c.done(() => schema as AuthSchema)
}

export function validateAuthStatus(v: unknown): Validation<AuthStatus> {
  const c = new IssueCollector()
  if (!isObject(v)) { c.add('', 'type', 'status must be an object'); return c.done(() => ({ state: 'unsupported' })) }
  rejectUnknownKeys(c, '', v, ['state', 'method', 'expiresAt', 'detail'])
  const state = v['state']
  if (!isOneOf(AUTH_STATES, state)) c.add('state', 'enum', `state must be one of ${AUTH_STATES.join('|')}`)
  const method = v['method']
  if (method !== undefined) {
    if (typeof method !== 'string' || !PLUGIN_ID_PATTERN.test(method)) c.add('method', 'type', 'method must be a method id')
    else if (!isOneOf(['authenticated', 'expired', 'invalid'], state)) c.add('method', 'unexpected', 'method is only for authenticated, expired or invalid')
  }
  const expiresAt = v['expiresAt']
  if (expiresAt !== undefined) {
    if (!isTimestamp(expiresAt)) c.add('expiresAt', 'timestamp', 'expiresAt must be a UTC ISO 8601 timestamp ending with Z')
    else if (!isOneOf(['authenticated', 'expired'], state)) c.add('expiresAt', 'unexpected', 'expiresAt is only for authenticated or expired')
  }
  const detail = optText(c, '', v, 'detail')
  if (detail !== undefined && hasControl(detail)) c.add('detail', 'type', 'detail must not contain control characters')
  return c.done(() => v as unknown as AuthStatus)
}

/** 値の検査。issue の文面に値を入れない（key と型だけ）。 */
function checkValues(c: IssueCollector, path: string, fields: readonly AuthFormField[], raw: JsonObject): Record<string, AuthValue> {
  const out = Object.create(null) as Record<string, AuthValue>
  rejectUnknownKeys(c, path, raw, fields.map((f) => f.key))
  for (const f of fields) {
    const x = raw[f.key]
    const p = join(path, f.key)
    if (x === undefined || x === '') { if (f.required) c.add(p, 'required', `${f.key} is required`); continue }
    if (typeof x !== f.type || (typeof x === 'number' && !Number.isFinite(x))) { c.add(p, 'type', `${f.key} must be a ${f.type}`); continue }
    if (typeof x === 'string' && x.length > VALUE_MAX) { c.add(p, 'too_long', `${f.key} is too long`); continue }
    out[f.key] = x as AuthValue
  }
  return out
}

/** 入力を schema に照らして検査する。返す値は検査済みの複製（values は prototype 無し）。 */
export function validateAuthInput(schema: AuthSchema | null, v: unknown): Validation<AuthInput> {
  const c = new IssueCollector()
  if (!isObject(v)) { c.add('', 'type', 'input must be an object'); return c.done(() => ({ method: '' })) }
  rejectUnknownKeys(c, '', v, ['method', 'values'])
  const id = reqString(c, '', v, 'method')
  const method = id === undefined ? undefined : schema?.methods.find((m) => m.id === id)
  if (id !== undefined && method === undefined) c.add('method', 'unknown_method', 'method is not declared in the auth schema')
  let values: Record<string, AuthValue> | undefined
  if (method?.type === 'form') {
    const raw = reqObject(c, '', v, 'values')
    if (raw !== undefined) values = checkValues(c, 'values', method.fields, raw)
  } else if (method !== undefined && v['values'] !== undefined) {
    c.add('values', 'unexpected', `values are not accepted for a ${method.type} method`)
  }
  return c.done(() => (values === undefined ? { method: id as string } : { method: id as string, values }))
}

export function validateAuthInteractionRequest(v: unknown): Validation<AuthInteractionRequest> {
  const c = new IssueCollector()
  if (!isObject(v)) { c.add('', 'type', 'request must be an object'); return c.done(() => ({ kind: 'callback' })) }
  const kind = v['kind']
  if (!isOneOf(AUTH_INTERACTION_KINDS, kind)) { c.add('kind', 'enum', `kind must be one of ${AUTH_INTERACTION_KINDS.join('|')}`); return c.done(() => ({ kind: 'callback' })) }
  const optTimestamp = (): void => {
    if (v['expiresAt'] !== undefined && !isTimestamp(v['expiresAt'])) c.add('expiresAt', 'timestamp', 'expiresAt must be a UTC ISO 8601 timestamp ending with Z')
  }
  let out: AuthInteractionRequest = { kind: 'callback' }
  if (kind === 'openLink') {
    rejectUnknownKeys(c, '', v, ['kind', 'url'])
    if (v['url'] === undefined) c.add('url', 'required', 'url is required')
    else if (!isOpenableUrl(v['url'])) c.add('url', 'url', 'url must be https without userinfo, or http on loopback')
    out = { kind, url: v['url'] as string }
  } else if (kind === 'callback') {
    rejectUnknownKeys(c, '', v, ['kind', 'expiresAt'])
    optTimestamp()
    out = v['expiresAt'] === undefined ? { kind } : { kind, expiresAt: v['expiresAt'] as string }
  } else if (kind === 'code') {
    rejectUnknownKeys(c, '', v, ['kind', 'label'])
    const label = v['label'] === undefined ? undefined : checkLabel(c, '', v)
    out = label === undefined ? { kind } : { kind, label }
  } else if (kind === 'deviceCode') {
    rejectUnknownKeys(c, '', v, ['kind', 'userCode', 'verificationUri', 'verificationUriComplete', 'expiresAt'])
    const userCode = reqString(c, '', v, 'userCode')
    if (userCode !== undefined && (userCode.length > 64 || hasControl(userCode))) c.add('userCode', 'type', 'userCode must be short text')
    if (v['verificationUri'] === undefined) c.add('verificationUri', 'required', 'verificationUri is required')
    else if (!isOpenableUrl(v['verificationUri'])) c.add('verificationUri', 'url', 'verificationUri must be https without userinfo, or http on loopback')
    if (v['verificationUriComplete'] !== undefined && !isOpenableUrl(v['verificationUriComplete'])) c.add('verificationUriComplete', 'url', 'verificationUriComplete must be https without userinfo, or http on loopback')
    optTimestamp()
    out = v as unknown as AuthInteractionRequest
  } else {
    rejectUnknownKeys(c, '', v, ['kind', 'fields'])
    const fields = checkFieldList(c, '', v)
    out = { kind, fields: fields ?? [] }
  }
  return c.done(() => out)
}

/** Host の応答を、対応する要求に照らして検査する。issue の文面に応答の値を入れない。 */
export function validateAuthInteractionResponse(req: AuthInteractionRequest, v: unknown): Validation<AuthInteractionResponse> {
  const c = new IssueCollector()
  const fallback: AuthInteractionResponse = { kind: 'callback', reachable: false }
  if (!isObject(v)) { c.add('', 'type', 'response must be an object'); return c.done(() => fallback) }
  if (v['kind'] !== req.kind) { c.add('kind', 'mismatch', `response kind must be ${req.kind}`); return c.done(() => fallback) }
  let out: AuthInteractionResponse = fallback
  const flag = (key: 'opened' | 'reachable' | 'shown'): boolean => {
    rejectUnknownKeys(c, '', v, ['kind', key])
    return reqBoolean(c, '', v, key) ?? false
  }
  if (req.kind === 'openLink') out = { kind: 'openLink', opened: flag('opened') }
  else if (req.kind === 'callback') out = { kind: 'callback', reachable: flag('reachable') }
  else if (req.kind === 'deviceCode') out = { kind: 'deviceCode', shown: flag('shown') }
  else if (req.kind === 'code') {
    rejectUnknownKeys(c, '', v, ['kind', 'code'])
    const code = reqString(c, '', v, 'code')
    if (code !== undefined && code.length > 4096) c.add('code', 'too_long', 'code is too long')
    out = { kind: 'code', code: code ?? '' }
  } else {
    rejectUnknownKeys(c, '', v, ['kind', 'values'])
    const raw = reqObject(c, '', v, 'values')
    out = { kind: 'secret', values: raw === undefined ? {} : checkValues(c, 'values', req.fields, raw) }
  }
  return c.done(() => out)
}

/** defineAuth が作った export の印。plugin に同梱された Framework の複製どうしでも同じ値になる。 */
const AUTH_EXPORT = Symbol.for('kuroco.framework.authExport')
const AUTH_ATTACH = Symbol.for('kuroco.framework.authAttach')
export const AUTH_FRAMEWORK_VERSION = 1 as const

/**
 * 認証の実装を named export `auth` にする。Plugin が返した状態を検査し、契約に合わない物は auth_status_invalid で失敗にする
 * （未知の欄に秘密を載せた状態を利用側へ通さない）。
 */
export function defineAuth(impl: AuthImplementation): AuthExport {
  const raw = impl as unknown
  if (typeof raw !== 'object' || raw === null || typeof (raw as AuthImplementation).status !== 'function' || typeof (raw as AuthImplementation).authenticate !== 'function') {
    throw authError('auth_export_invalid', 'defineAuth needs an object with status and authenticate functions')
  }
  let reader: (() => Promise<AuthSecret | null>) | undefined
  const checked = async (run: () => Promise<AuthStatus>): Promise<AuthStatus> => {
    const v = validateAuthStatus(await run())
    if (!v.ok) throw authError('auth_status_invalid', v.issues.map((i) => `${i.path}:${i.code}`).join(', '))
    return Object.freeze({ ...v.value })
  }
  const out: AuthExport = {
    status: (ctx) => checked(async () => impl.status(ctx)),
    authenticate: (input, ctx) => checked(async () => impl.authenticate(input, ctx)),
    credential: async () => {
      if (reader === undefined) throw authError('auth_store_unavailable', 'the protected auth store is not attached to this plugin')
      return reader()
    },
  }
  Object.defineProperty(out, AUTH_EXPORT, { value: AUTH_FRAMEWORK_VERSION })
  Object.defineProperty(out, AUTH_ATTACH, { value: (r: () => Promise<AuthSecret | null>): void => { reader = r } })
  return Object.freeze(out)
}

/** defineAuth（作者用 Framework の実行時 import）で作られた export か。型だけの準拠は通さない。 */
export function isAuthExport(v: unknown): v is AuthExport {
  return typeof v === 'object' && v !== null && (v as Record<symbol, unknown>)[AUTH_EXPORT] === AUTH_FRAMEWORK_VERSION
}

/** runtime 専用: その agent の保護 store の読み取りを、Plugin の auth export へ接続する。index.ts からは公開しない。 */
export function attachAuthStore(exp: AuthExport, reader: () => Promise<AuthSecret | null>): void {
  if (!isAuthExport(exp)) throw authError('auth_export_invalid', 'the auth export was not created with defineAuth')
  ;(exp as unknown as Record<symbol, (r: () => Promise<AuthSecret | null>) => void>)[AUTH_ATTACH]!(reader)
}
