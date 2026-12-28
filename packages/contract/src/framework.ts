import type { AuthSecret } from './auth.js'
import { KurocoError } from './errors.js'
import {
  MESSAGE_KINDS,
  validateMessagePayload,
  type AssistantBlockBody, type AttachmentRef, type ContextBody, type Message, type NoticeBody, type ResultBody, type StatusBody,
  type TaskBody, type ToolCallBody, type ToolResultBody, type UserMessageBody,
} from './messages.js'

/** 型付きの入力ブロック。image は base64 の実データと media type を持つ。Framework は中身を作らず・変えない。 */
export type PromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: string; data: string }
/** 継続入力の 1 件。文字列だけの形か、型付きブロックの列。 */
export type PromptInput =
  | { text: string; blocks?: undefined; attachments?: AttachmentRef[] }
  | { blocks: PromptBlock[]; text?: undefined; attachments?: AttachmentRef[] }
/**
 * 単発の入力（文字列か型付きブロックの列）か、開いたままの入力 stream。入力 stream を閉じるとセッションの終了になる。
 * image を扱えない plugin は、その入力を明示して拒否する（notice か失敗）。黙って落とさず、代わりの画像を作らない。
 */
export type Prompt = string | PromptBlock[] | AsyncIterable<PromptInput>

export type PermissionResult =
  | { behavior: 'allow'; updatedInput?: Record<string, unknown>; updatedPermissions?: unknown[] }
  | { behavior: 'deny'; message: string }
/**
 * Tool の承認・質問の窓口。判断は利用側が行い、plugin が実際の実行先へ接合する。
 * 「今後も許可」は、実行先が示した許可の更新の候補（request.suggestions）を、allow の updatedPermissions へ入れて返す。
 * Framework は suggestions・updatedPermissions の中身を見ず、変えない。扱えない plugin は明示する（notice か失敗）。
 * 中断の signal は持たない（中断は abort だけ）。
 */
export type CanUseTool = (
  toolName: string, input: Record<string, unknown>, request: { toolUseId?: string; title?: string; suggestions?: unknown[] },
) => Promise<PermissionResult>

const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'] as const
/** Claude Agent SDK の PermissionMode と同じ値域。 */
export type PermissionMode = (typeof PERMISSION_MODES)[number]

/** Claude Agent SDK の McpServerToolPolicy と同じ形。 */
export interface McpServerToolPolicy {
  name: string
  permission_policy?: 'always_allow' | 'always_ask' | 'always_deny'
  org_max_permission?: 'allow' | 'ask' | 'blocked'
}
export interface McpStdioServerConfig { type?: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; timeout?: number; alwaysLoad?: boolean }
export interface McpSSEServerConfig { type: 'sse'; url: string; headers?: Record<string, string>; tools?: McpServerToolPolicy[]; timeout?: number; alwaysLoad?: boolean }
export interface McpHttpServerConfig { type: 'http'; url: string; headers?: Record<string, string>; tools?: McpServerToolPolicy[]; timeout?: number; alwaysLoad?: boolean }
/** 同一 process の MCP server。instance は複製せず参照のまま plugin へ渡す。 */
export interface McpSdkServerConfig { type: 'sdk'; name: string; instance: object; tools?: McpServerToolPolicy[]; timeout?: number }
/** Claude Agent SDK の McpServerConfig と同じ判別共用体（stdio / sse / http / sdk）。 */
export type McpServerConfig = McpStdioServerConfig | McpSSEServerConfig | McpHttpServerConfig | McpSdkServerConfig

/** Claude Agent SDK 0.3.358 の SandboxSettings と同じ形。最上位は SDK と同じく未知の key を通す。入れ子は SDK に実在する field だけを型付けする。 */
export interface SandboxSettings {
  enabled?: boolean
  failIfUnavailable?: boolean
  autoAllowBashIfSandboxed?: boolean
  allowUnsandboxedCommands?: boolean
  network?: {
    covers?: 'commands' | 'everything'
    allowedDomains?: string[]
    deniedDomains?: string[]
    allow?: Array<string | { path?: string | string[]; when?: string; domain: string | string[]; access?: 'read' }>
    ask?: Array<string | {
      path?: string | string[]; when?: string; domain: string | string[]; access?: 'write'
      unless?: Array<string | { path?: string | string[]; when?: string; domain?: string | string[]; mutations?: string[] }>
      reason?: string; yesLasts?: 'request' | 'session'; yesCovers?: string | string[]
    }>
    deny?: Array<string | {
      path?: string | string[]; when?: string; domain: string | string[]; access?: 'write'
      unless?: Array<string | { path?: string | string[]; when?: string; domain?: string | string[]; mutations?: string[] }>
      reason?: string; yesLasts?: 'request' | 'session'; yesCovers?: string | string[]
    }>
    trustGitOverSsh?: string[]
    strictAllowlist?: boolean
    allowManagedDomainsOnly?: boolean
    allowUnixSockets?: string[]
    allowAllUnixSockets?: boolean
    allowLocalBinding?: boolean
    allowLocalPorts?: number[]
    allowMachLookup?: string[]
    httpProxyPort?: number
    socksProxyPort?: number
    tlsTerminate?: { caCertPath?: string; caKeyPath?: string; excludeDomains?: string[]; onlyWhereNeeded?: boolean; extraCaCertPaths?: string[] }
  }
  filesystem?: {
    allowWrite?: string[]
    denyWrite?: string[]
    denyRead?: string[]
    allowRead?: string[]
    allowManagedReadPathsOnly?: boolean
    allow?: Array<string | { path: string | string[] }>
    deny?: Array<string | { path: string | string[]; access?: 'write' }>
    ask?: Array<string | { path: string | string[]; access?: 'write'; reason?: string; yesLasts?: 'session' }>
    disabled?: boolean
  }
  credentials?: {
    preset?: 'none' | 'standard'
    files?: Array<{
      path: string; mode: 'deny' | 'mask'; extract?: string; onExtractNoMatch?: 'deny' | 'error' | 'warn'; decode?: 'jwt'
      maskClaims?: string[]; maskDuplicates?: boolean; injectHosts?: string[]
    }>
    envVars?: Array<{
      name: string; mode: 'deny' | 'mask'; extract?: string; onExtractNoMatch?: 'deny' | 'error' | 'warn'; decode?: 'jwt'
      maskClaims?: string[]; injectHosts?: string[]
    }>
    allowPlaintextInject?: boolean
    awsPairs?: Array<{ accessKeyIdVar: string; secretAccessKeyVar: string; sessionTokenVar?: string }>
    sigv4?: { streaming?: 'deny' | 'passthrough'; presigned?: 'deny' | 'passthrough'; sigv4a?: 'deny' | 'passthrough' }
  }
  ignoreViolations?: Record<string, string[]>
  enableWeakerNestedSandbox?: boolean
  allowNestedUserNamespaces?: boolean
  allowNewRepositories?: boolean
  enableWeakerNetworkIsolation?: boolean
  allowAppleEvents?: boolean
  limits?: 'all' | 'network'
  excludedCommands?: string[]
  allowManagedExcludedCommandsOnly?: boolean
  ripgrep?: { command: string; args?: string[] }
  bwrapPath?: string
  socatPath?: string
  [key: string]: unknown
}

/** Claude Agent SDK の OutputFormat と同じ形（json_schema だけ）。 */
export interface OutputFormat { type: 'json_schema'; schema: Record<string, unknown> }

/** 共通 options。未対応の項目は各 plugin が明示する（notice か失敗）。モデルの指定はここに入れない。 */
export interface Options {
  resume?: string
  sessionId?: string
  systemPrompt?: string | { type: 'preset'; preset: string; append?: string }
  permissionMode?: PermissionMode
  mcpServers?: Record<string, McpServerConfig>
  cwd?: string
  env?: Record<string, string | undefined>
  allowedTools?: string[]
  disallowedTools?: string[]
  sandbox?: SandboxSettings
  outputFormat?: OutputFormat
  /** 1 実行要求の中での、実行先のモデル呼出回数の上限。正の安全な整数。強制できない plugin は明示して拒否する。 */
  maxTurns?: number
  canUseTool?: CanUseTool
}

export const OPTION_KEYS = [
  'resume', 'sessionId', 'systemPrompt', 'permissionMode', 'mcpServers', 'cwd', 'env', 'allowedTools', 'disallowedTools',
  'sandbox', 'outputFormat', 'maxTurns', 'canUseTool',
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
  /**
   * この model instance に束縛された agent の保護 store を読む（未認証は null）。
   * 束縛は runtime が生成のたびに行う。束縛の無い生成（runtime を通さない直接の呼び出し）は auth_store_unavailable。
   */
  credential(): Promise<AuthSecret | null>
}

/** runtime が model instance へ束縛する物。公開 I/F ではない。 */
export interface ModelHost { credential(): Promise<AuthSecret | null> }

export interface PluginImplementation {
  /** 戻り値の Promise の解決がセッションの終了（出力 stream の終端）。拒否は stream の失敗になる。 */
  query(input: { prompt: Prompt }, context: QueryContext): Promise<void>
  abort(): Promise<void>
}

export type ModelExport = (options: Options) => Model

/** defineModel が作った export の印。plugin に同梱された Framework の複製どうしでも同じ値になる。 */
const MODEL_EXPORT = Symbol.for('kuroco.framework.modelExport')
const MODEL_BIND = Symbol.for('kuroco.framework.modelBind')
export const FRAMEWORK_VERSION = 1 as const

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const isKurocoError = (e: unknown): boolean => typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'KurocoError'

/** defineModel（作者用 Framework の実行時 import）で作られた export か。型だけの準拠は通さない。 */
export function isModelExport(v: unknown): v is ModelExport {
  return typeof v === 'function' && (v as unknown as Record<symbol, unknown>)[MODEL_EXPORT] === FRAMEWORK_VERSION
}

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null) return false
  const p: unknown = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}

/** 素の object と配列だけを複製して凍結する。関数（canUseTool）や class の instance（SDK の MCP server 等）は参照のまま渡す。 */
function isolate(v: unknown, seen: Map<object, unknown>): unknown {
  if (!Array.isArray(v) && !isPlain(v)) return v
  const hit = seen.get(v)
  if (hit !== undefined) return hit
  // 素の object は prototype 無しで複製する（入れ子でも Object.prototype 上の値を読ませない）
  const out: Record<string, unknown> | unknown[] = Array.isArray(v) ? [] : (Object.create(null) as Record<string, unknown>)
  seen.set(v, out)
  for (const k of Object.keys(v)) {
    // 代入ではなく定義（__proto__ という key で prototype を差し替えさせない）
    Object.defineProperty(out, k, { value: isolate((v as Record<string, unknown>)[k], seen), enumerable: true, writable: true, configurable: true })
  }
  return Object.freeze(out)
}

const own = (o: Record<string, unknown>, k: string): unknown => (Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined)
const isStrings = (v: unknown): boolean => Array.isArray(v) && v.every((x: unknown) => typeof x === 'string')
const isFiniteNumber = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v)
const isBool = (v: unknown): boolean => typeof v === 'boolean'
function isStringMap(v: unknown): boolean {
  if (!isPlain(v)) return false
  const o: Record<string, unknown> = v
  return Object.keys(o).every((k) => typeof o[k] === 'string')
}
const extraKey = (o: Record<string, unknown>, keys: readonly string[]): string | undefined => Object.keys(o).find((k) => !keys.includes(k))
const TOOL_POLICIES: readonly unknown[] = ['always_allow', 'always_ask', 'always_deny']
const ORG_MAX: readonly unknown[] = ['allow', 'ask', 'blocked']
function isToolPolicy(t: unknown): boolean {
  if (!isPlain(t)) return false
  if (extraKey(t, ['name', 'permission_policy', 'org_max_permission']) !== undefined || typeof own(t, 'name') !== 'string') return false
  const pp = own(t, 'permission_policy')
  const om = own(t, 'org_max_permission')
  return (pp === undefined || TOOL_POLICIES.includes(pp)) && (om === undefined || ORG_MAX.includes(om))
}
const isToolPolicies = (v: unknown): boolean => Array.isArray(v) && v.every(isToolPolicy)

/** mcpServers の 1 件が McpServerConfig の形でなければ、理由を返す。 */
function mcpServerError(v: unknown): string | undefined {
  if (!isPlain(v)) return 'must be an object'
  const o: Record<string, unknown> = v
  const type = own(o, 'type')
  const opt = (k: string, ok: (x: unknown) => boolean): boolean => own(o, k) === undefined || ok(own(o, k))
  const str = (k: string): boolean => typeof own(o, k) === 'string'
  let keys: readonly string[]
  let ok: boolean
  if (type === undefined || type === 'stdio') {
    keys = ['type', 'command', 'args', 'env', 'timeout', 'alwaysLoad']
    ok = str('command') && opt('args', isStrings) && opt('env', isStringMap) && opt('timeout', isFiniteNumber) && opt('alwaysLoad', isBool)
  } else if (type === 'sse' || type === 'http') {
    keys = ['type', 'url', 'headers', 'tools', 'timeout', 'alwaysLoad']
    ok = str('url') && opt('headers', isStringMap) && opt('tools', isToolPolicies) && opt('timeout', isFiniteNumber) && opt('alwaysLoad', isBool)
  } else if (type === 'sdk') {
    keys = ['type', 'name', 'instance', 'tools', 'timeout']
    const inst = own(o, 'instance')
    ok = str('name') && typeof inst === 'object' && inst !== null && opt('tools', isToolPolicies) && opt('timeout', isFiniteNumber)
  } else {
    return 'has an unsupported type (expected stdio, sse, http or sdk)'
  }
  const extra = extraKey(o, keys)
  if (extra !== undefined) return 'has an unknown key: ' + extra
  return ok ? undefined : 'does not match the ' + (type === undefined ? 'stdio' : String(type)) + ' server config'
}

const SANDBOX_BOOLEANS = [
  'enabled', 'failIfUnavailable', 'autoAllowBashIfSandboxed', 'allowUnsandboxedCommands', 'allowNewRepositories',
  'enableWeakerNetworkIsolation', 'allowAppleEvents', 'allowManagedExcludedCommandsOnly', 'enableWeakerNestedSandbox', 'allowNestedUserNamespaces',
] as const

type Check = (x: unknown) => boolean
type Spec = Readonly<Record<string, Check>>
const isStr: Check = (v) => typeof v === 'string'
const isArray: Check = (v) => Array.isArray(v)
const isNumbers: Check = (v) => Array.isArray(v) && v.every((x: unknown) => isFiniteNumber(x))
const isOneOrMany: Check = (v) => typeof v === 'string' || isStrings(v)
const oneOf = (...xs: readonly unknown[]): Check => (v) => xs.includes(v)
const arrayOf = (ok: Check): Check => (v) => Array.isArray(v) && v.every((x: unknown) => ok(x))
/** spec に在る自身の key のうち、値が合わない最初の key を返す。spec に無い key は見ない（SDK の $strip と同じく拒否しない）。 */
function badField(o: Record<string, unknown>, spec: Spec): string | undefined {
  return Object.keys(spec).find((k) => {
    const x = own(o, k)
    const ok = spec[k]
    return x !== undefined && ok !== undefined && !ok(x)
  })
}
const objectOf = (spec: Spec, required: readonly string[] = []): Check => (v) => isPlain(v) && required.every((k) => own(v, k) !== undefined) && badField(v, spec) === undefined
/** SDK で $strict の規則: 文字列か、spec の key だけを持つ object（path は必須）。 */
const pathRule = (extra: Spec): Check => (v) => {
  if (typeof v === 'string') return true
  const spec: Spec = { path: isOneOrMany, ...extra }
  return isPlain(v) && extraKey(v, Object.keys(spec)) === undefined && own(v, 'path') !== undefined && badField(v, spec) === undefined
}

// SDK 0.3.358 の PublishedSandboxSettingsSchema に実在する field だけ。
// ZodCatch の field（covers・limits・bwrapPath・socatPath）は SDK が不正値を拒否しないので検査しない。
// ZodPreprocess の要素（network の allow / ask / deny、credentials の files / envVars）は配列である事だけを見る。
const SANDBOX_NETWORK: Spec = {
  allowedDomains: isStrings, deniedDomains: isStrings, allow: isArray, ask: isArray, deny: isArray, trustGitOverSsh: isStrings,
  strictAllowlist: isBool, allowManagedDomainsOnly: isBool, allowUnixSockets: isStrings, allowAllUnixSockets: isBool, allowLocalBinding: isBool,
  allowLocalPorts: isNumbers, allowMachLookup: isStrings, httpProxyPort: isFiniteNumber, socksProxyPort: isFiniteNumber,
  tlsTerminate: objectOf({ caCertPath: isStr, caKeyPath: isStr, excludeDomains: isStrings, onlyWhereNeeded: isBool, extraCaCertPaths: isStrings }),
}
const SANDBOX_FILESYSTEM: Spec = {
  allowWrite: isStrings, denyWrite: isStrings, denyRead: isStrings, allowRead: isStrings, allowManagedReadPathsOnly: isBool,
  allow: arrayOf(pathRule({})),
  deny: arrayOf(pathRule({ access: oneOf('write') })),
  ask: arrayOf(pathRule({ access: oneOf('write'), reason: isStr, yesLasts: oneOf('session') })),
  disabled: isBool,
}
const SIGV4 = oneOf('deny', 'passthrough')
const SANDBOX_CREDENTIALS: Spec = {
  preset: oneOf('none', 'standard'), files: isArray, envVars: isArray, allowPlaintextInject: isBool,
  awsPairs: arrayOf(objectOf({ accessKeyIdVar: isStr, secretAccessKeyVar: isStr, sessionTokenVar: isStr }, ['accessKeyIdVar', 'secretAccessKeyVar'])),
  sigv4: objectOf({ streaming: SIGV4, presigned: SIGV4, sigv4a: SIGV4 }),
}
const SANDBOX_NESTED: ReadonlyArray<readonly [string, Spec]> = [['network', SANDBOX_NETWORK], ['filesystem', SANDBOX_FILESYSTEM], ['credentials', SANDBOX_CREDENTIALS]]

/** sandbox が SandboxSettings の形でなければ、理由を返す。 */
function sandboxError(v: unknown): string | undefined {
  if (!isPlain(v)) return 'must be an object'
  const o: Record<string, unknown> = v
  for (const k of SANDBOX_BOOLEANS) if (own(o, k) !== undefined && !isBool(own(o, k))) return k + ' must be a boolean'
  for (const [k, spec] of SANDBOX_NESTED) {
    const n = own(o, k)
    if (n === undefined) continue
    if (!isPlain(n)) return k + ' must be an object'
    const bad = badField(n, spec)
    if (bad !== undefined) return k + '.' + bad + ' is invalid'
  }
  const iv = own(o, 'ignoreViolations')
  if (iv !== undefined && !(isPlain(iv) && Object.keys(iv).every((k) => isStrings(own(iv, k))))) return 'ignoreViolations must be a record of string arrays'
  if (own(o, 'excludedCommands') !== undefined && !isStrings(own(o, 'excludedCommands'))) return 'excludedCommands must be an array of strings'
  const rg = own(o, 'ripgrep')
  if (rg !== undefined && !(isPlain(rg) && typeof own(rg, 'command') === 'string' && (own(rg, 'args') === undefined || isStrings(own(rg, 'args'))))) {
    return 'ripgrep must be { command, args? }'
  }
  return undefined
}

/**
 * options の形を検査し、深く複製して凍結した値を返す（呼び出し側の後からの変更・別の生成との共有を、入れ子の env・mcpServers 等まで断つ）。
 * 最上位は素の object だけを受け入れ、自身の列挙可能な key だけを写してから検査する（prototype 経由の値は読まず、渡さない）。
 */
export function checkOptions(options: unknown): Options {
  const bad = (message: string): KurocoError => new KurocoError('unsupported', 'invalid_options', message)
  if (!isPlain(options)) throw bad('options must be a plain object')
  const raw = Object.create(null) as Record<string, unknown>
  for (const k of Object.keys(options)) {
    if (!(OPTION_KEYS as readonly string[]).includes(k)) throw bad('unknown option: ' + k)
    Object.defineProperty(raw, k, { value: options[k], enumerable: true, writable: true, configurable: true })
  }
  for (const k of ['resume', 'sessionId', 'cwd'] as const) {
    if (raw[k] !== undefined && typeof raw[k] !== 'string') throw bad(k + ' must be a string')
  }
  if (raw.permissionMode !== undefined && !(PERMISSION_MODES as readonly unknown[]).includes(raw.permissionMode)) {
    throw bad('permissionMode must be one of: ' + PERMISSION_MODES.join(', '))
  }
  for (const k of ['allowedTools', 'disallowedTools'] as const) {
    if (raw[k] !== undefined && !isStrings(raw[k])) throw bad(k + ' must be an array of strings')
  }
  const sp = raw.systemPrompt
  if (sp !== undefined && typeof sp !== 'string') {
    if (!isPlain(sp) || own(sp, 'type') !== 'preset' || typeof own(sp, 'preset') !== 'string' || (own(sp, 'append') !== undefined && typeof own(sp, 'append') !== 'string')) {
      throw bad('systemPrompt must be a string or a preset object ({ type, preset, append? })')
    }
  }
  const mcp = raw.mcpServers
  if (mcp !== undefined) {
    if (!isPlain(mcp)) throw bad('mcpServers must be an object')
    for (const name of Object.keys(mcp)) {
      const why = mcpServerError(mcp[name])
      if (why !== undefined) throw bad('mcpServers.' + name + ' ' + why)
    }
  }
  const env = raw.env
  if (env !== undefined && (!isPlain(env) || Object.values(env).some((x) => x !== undefined && typeof x !== 'string'))) {
    throw bad('env must be an object of strings')
  }
  if (raw.sandbox !== undefined) {
    const why = sandboxError(raw.sandbox)
    if (why !== undefined) throw bad('sandbox: ' + why)
  }
  const of = raw.outputFormat
  if (of !== undefined && !(isPlain(of) && extraKey(of, ['type', 'schema']) === undefined && own(of, 'type') === 'json_schema' && isPlain(own(of, 'schema')))) {
    throw bad('outputFormat must be { type: json_schema, schema: object }')
  }
  const turns = raw.maxTurns
  if (turns !== undefined && (typeof turns !== 'number' || !Number.isSafeInteger(turns) || turns <= 0)) {
    throw bad('maxTurns must be a positive safe integer')
  }
  if (raw.canUseTool !== undefined && typeof raw.canUseTool !== 'function') throw bad('canUseTool must be a function')
  // 返す値の最上位も prototype を持たせない（受け取った側が options.x と読んでも Object.prototype 上の値は現れない）
  const seen = new Map<object, unknown>()
  const out = Object.create(null) as Record<string, unknown>
  for (const k of Object.keys(raw)) {
    Object.defineProperty(out, k, { value: isolate(raw[k], seen), enumerable: true, writable: true, configurable: true })
  }
  return Object.freeze(out) as Options
}

const badRequest = (message: string): KurocoError => new KurocoError('unsupported', 'invalid_request', message)

/** 型付きブロックの列の形だけを検査する。中身は複製も変更もしない。 */
function checkBlocks(v: unknown): void {
  if (!Array.isArray(v) || v.length === 0) throw badRequest('blocks must be a non-empty array')
  for (const b of v as unknown[]) {
    if (typeof b !== 'object' || b === null) throw badRequest('a block must be an object')
    const { type, text, mediaType, data } = b as { type?: unknown; text?: unknown; mediaType?: unknown; data?: unknown }
    if (type === 'text') {
      if (typeof text !== 'string') throw badRequest('a text block requires text')
    } else if (type === 'image') {
      if (typeof mediaType !== 'string' || mediaType === '' || typeof data !== 'string' || data === '') {
        throw badRequest('an image block requires mediaType and base64 data')
      }
    } else {
      throw badRequest('unknown block type')
    }
  }
}

function checkPromptInput(v: unknown): void {
  if (typeof v !== 'object' || v === null) throw badRequest('an input must be { text } or { blocks }')
  const { text, blocks } = v as { text?: unknown; blocks?: unknown }
  if (blocks !== undefined) {
    if (text !== undefined) throw badRequest('an input takes either text or blocks, not both')
    checkBlocks(blocks)
    return
  }
  if (typeof text !== 'string') throw badRequest('an input must be { text } or { blocks }')
}

function checkPrompt(input: unknown): Prompt {
  const p = typeof input === 'object' && input !== null ? (input as { prompt?: unknown }).prompt : undefined
  if (typeof p === 'string') return p
  if (Array.isArray(p)) { checkBlocks(p); return p as PromptBlock[] }
  if (typeof p === 'object' && p !== null && typeof (p as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function') {
    return p as AsyncIterable<PromptInput>
  }
  throw badRequest('query requires { prompt } as a string, an array of blocks, or an async iterable')
}

interface Feed { prompt: Prompt; close(): void }

/**
 * 継続入力を包む。各入力の形を検査し、close() で入力側を終わらせる
 * （出力を読むのをやめた時・plugin の query が終わった時に、入力の待ちを取り残さない）。
 * 入力元の next() が返らないままでも、close() の後の next() はすぐ終端を返す。
 */
function feedOf(p: Prompt, onInput: () => void): Feed {
  if (typeof p === 'string' || Array.isArray(p)) return { prompt: p, close: () => { /* 単発は閉じる物が無い */ } }
  const done = { done: true as const, value: undefined }
  let closed = false
  let src: AsyncIterator<PromptInput> | undefined
  let release: (() => void) | undefined
  const stop = new Promise<void>((r) => { release = r })
  const close = (): void => {
    if (closed) return
    closed = true
    release?.()
    const it = src
    if (it !== undefined && typeof it.return === 'function') {
      try { void Promise.resolve(it.return()).catch(() => { /* 入力元の後始末の失敗は出力に影響させない */ }) } catch { /* 同上 */ }
    }
  }
  const iterator: AsyncIterator<PromptInput> = {
    async next(): Promise<IteratorResult<PromptInput>> {
      if (closed) return done
      src ??= p[Symbol.asyncIterator]()
      const r: IteratorResult<PromptInput> = await Promise.race([src.next(), stop.then(() => done)])
      if (closed || r.done === true) return done
      checkPromptInput(r.value)
      onInput()
      return { done: false, value: r.value }
    },
    async return(): Promise<IteratorResult<PromptInput>> { close(); return done },
  }
  return { prompt: { [Symbol.asyncIterator]: () => iterator }, close }
}

/**
 * 作者用の入口。named export を `export const x = defineModel((options) => ({ query, abort }))` の形で作る。
 * 共通 Model の生成、出力 stream の構築、順序と終端、message の形式検査を Framework が持つ。
 * create は利用側がモデルを選んだ時点で呼ばれる。実行は query で始まる。
 */
export function defineModel(create: (options: Options) => PluginImplementation): ModelExport {
  if (typeof create !== 'function') throw new KurocoError('contract', 'invalid_definition', 'defineModel requires a function')
  const build = (options: Options, host: ModelHost | undefined): Model => {
    const bound = checkOptions(options)
    // 保護 store の読み取りは、この生成に渡された束縛だけを使う（export・module 単位の共有状態を持たない）
    const credential = async (): Promise<AuthSecret | null> => {
      if (host === undefined) throw new KurocoError('unsupported', 'auth_store_unavailable', 'the protected auth store is not bound to this model instance')
      return host.credential()
    }
    let impl: PluginImplementation
    try { impl = create(bound) } catch (e) {
      if (isKurocoError(e)) throw e
      throw new KurocoError('start', 'create_failed', errText(e), { cause: e })
    }
    if (typeof impl !== 'object' || impl === null || typeof impl.query !== 'function' || typeof impl.abort !== 'function') {
      throw new KurocoError('contract', 'invalid_implementation', 'the function passed to defineModel must return { query, abort }')
    }
    let active = false
    // 止める処理はターンごとに 1 つ。同じターンで重なった abort() と出力の return() は同じ Promise を共有し、impl.abort を二重に呼ばない。
    // ターンの境界（query の開始、継続入力を 1 件 plugin へ渡した時、result を書いた時、query の終了）で外し、次のターンは改めて止められる。
    let aborting: Promise<void> | undefined
    const turnBoundary = (): void => { aborting = undefined }
    const abortTurn = (): Promise<void> => {
      if (aborting !== undefined) return aborting
      let p: Promise<void>
      try { p = Promise.resolve(impl.abort()) } catch (e) { p = Promise.reject(e) }
      // 失敗した時は外す（同じターンでもやり直せる）
      const mine: Promise<void> = p.then(undefined, (e: unknown) => { if (aborting === mine) aborting = undefined; throw e })
      aborting = mine
      return mine
    }

    const query = (input: { prompt: Prompt }): AsyncIterable<Message> => {
      const fed = feedOf(checkPrompt(input), turnBoundary)
      if (active) throw new KurocoError('run', 'query_active', 'a query is already running on this model instance')
      active = true
      turnBoundary()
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
            if (kind === 'result') turnBoundary()
            wake()
          }
        }
        return Object.freeze(out) as unknown as MessageWriter
      }

      const settle = (next: 'ended' | 'failed', err?: unknown): void => {
        if (state === 'open') { state = next; failure = err }
        active = false
        turnBoundary()
        wake()
      }
      let run: Promise<void>
      try { run = Promise.resolve(impl.query({ prompt: fed.prompt }, Object.freeze({ messages, credential }))) } catch (e) { run = Promise.reject(e) }
      run.then(() => { fed.close(); settle('ended') }, (e: unknown) => { fed.close(); settle('failed', e) })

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
          fed.close()
          if (running) { try { await abortTurn() } catch { /* 読み手は既にいない */ } }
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
      try { await abortTurn() } catch (e) {
        if (isKurocoError(e)) throw e
        throw new KurocoError('run', 'abort_failed', errText(e), { cause: e })
      }
    }
    return Object.freeze({ query, abort })
  }
  const modelExport = (options: Options): Model => build(options, undefined)
  Object.defineProperty(modelExport, MODEL_EXPORT, { value: FRAMEWORK_VERSION })
  Object.defineProperty(modelExport, MODEL_BIND, { value: (options: Options, host: ModelHost): Model => build(options, host) })
  return modelExport
}

/** runtime 専用: その agent の保護 store の読み取りを束縛した model instance を作る。index.ts からは公開しない。 */
export function bindModel(exp: ModelExport, options: Options, host: ModelHost): Model {
  const bind = isModelExport(exp) ? (exp as unknown as Record<symbol, unknown>)[MODEL_BIND] : undefined
  if (typeof bind !== 'function') throw new KurocoError('contract', 'invalid_export', 'the export was not created with a defineModel that supports the protected auth store')
  if (typeof host !== 'object' || host === null || typeof host.credential !== 'function') throw new KurocoError('contract', 'invalid_definition', 'bindModel requires a credential reader')
  return (bind as (options: Options, host: ModelHost) => Model)(options, host)
}
