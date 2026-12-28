import { IssueCollector, isObject, join, rejectUnknownKeys, reqArray, reqObject, reqString, type JsonObject, type Validation } from './result.js'
import { PLUGIN_ID_PATTERN, VERSION_PATTERN, checkPackRelativePath } from './paths.js'
import { AUTH_EXPORT_NAME, checkAuthSchema, type AuthSchema } from './auth.js'

/** 配布アセットの根に置く manifest の名前。 */
export const ASSET_MANIFEST_FILE = 'manifest.json'

/** モデルの key・エージェント名に使えない名前（Promise との衝突、prototype の取り違え）。 */
const RESERVED = ['then', '__proto__', 'constructor', 'prototype']
export const isReservedName = (s: string): boolean => RESERVED.includes(s)

/** key は表示名を兼ねる参照キーで一意。value は実モデル名で重複してよい。 */
export interface AssetModel {
  key: string
  value: string
  /** 任意。その plugin 経由で選んだモデルが 1 回の推論で扱えるコンテキスト全体の上限（token）。正の安全な整数。未確認なら省く。 */
  contextWindow?: number
}
export interface AssetAgent {
  /** アセット内の相対パス（先頭の `./` は除いた形）。 */
  entry: string
  models: AssetModel[]
  defaultModel: string
  /** 任意。認証の宣言。省略 = 認証の契約に未対応。methods が空 = 認証不要。 */
  auth?: AuthSchema
}
export interface AssetManifest {
  /** アセット自身の版。 */
  version: string
  agents: Record<string, AssetAgent>
}

function keyProblem(key: string): string | undefined {
  if (key.length > 128) return 'key is longer than 128 characters'
  if (key !== key.trim()) return 'key has leading or trailing whitespace'
  for (let i = 0; i < key.length; i++) if (key.charCodeAt(i) < 32) return 'key contains a control character'
  if (isReservedName(key)) return `key is reserved: ${key}`
  return undefined
}

/** models と defaultModel の検査（配布 manifest と管理用 manifest で共通）。 */
export function checkAssetModels(c: IssueCollector, path: string, o: JsonObject): { models: AssetModel[]; defaultModel: string } | undefined {
  const before = c.issues.length
  const raw = reqArray(c, path, o, 'models')
  const models: AssetModel[] = []
  const seen = new Set<string>()
  if (raw !== undefined && raw.length === 0) c.add(join(path, 'models'), 'empty', 'models must not be empty')
  for (const [i, m] of (raw ?? []).entries()) {
    const p = join(join(path, 'models'), i)
    if (!isObject(m)) { c.add(p, 'type', 'model must be an object'); continue }
    rejectUnknownKeys(c, p, m, ['key', 'value', 'contextWindow'])
    const key = reqString(c, p, m, 'key')
    const value = reqString(c, p, m, 'value')
    if (key === undefined || value === undefined) continue
    const problem = keyProblem(key)
    if (problem !== undefined) { c.add(join(p, 'key'), 'invalid_key', problem); continue }
    if (seen.has(key)) { c.add(join(p, 'key'), 'duplicate', `duplicate model key: ${key}`); continue }
    seen.add(key)
    const cw = m['contextWindow']
    let contextWindow: number | undefined
    if (cw !== undefined) {
      if (typeof cw !== 'number' || !Number.isSafeInteger(cw) || cw <= 0) {
        c.add(join(p, 'contextWindow'), 'invalid_context_window', 'contextWindow must be a positive safe integer')
        continue
      }
      contextWindow = cw
    }
    models.push(contextWindow === undefined ? { key, value } : { key, value, contextWindow })
  }
  const defaultModel = reqString(c, path, o, 'defaultModel')
  if (defaultModel !== undefined && !seen.has(defaultModel)) c.add(join(path, 'defaultModel'), 'unknown_model', 'defaultModel must be one of the model keys')
  if (c.issues.length > before || defaultModel === undefined) return undefined
  return { models, defaultModel }
}

/** 配布アセットの manifest.json を、コードを読み込まずに検査する。 */
export function validateAssetManifest(v: unknown): Validation<AssetManifest> {
  const c = new IssueCollector()
  if (!isObject(v)) { c.add('', 'type', 'manifest must be an object'); return c.done(() => ({ version: '', agents: {} })) }
  rejectUnknownKeys(c, '', v, ['version', 'agents'])
  const version = reqString(c, '', v, 'version')
  if (version !== undefined && !VERSION_PATTERN.test(version)) c.add('version', 'version', 'version must be x.y.z[-pre]')
  const rawAgents = reqObject(c, '', v, 'agents')
  const agents: Record<string, AssetAgent> = {}
  const names = Object.keys(rawAgents ?? {})
  if (rawAgents !== undefined && names.length === 0) c.add('agents', 'empty', 'agents must not be empty')
  for (const name of names) {
    const p = join('agents', name)
    if (!PLUGIN_ID_PATTERN.test(name) || isReservedName(name)) { c.add(p, 'invalid_name', 'agent name must match [a-z0-9][a-z0-9._-]{0,63} and not be reserved'); continue }
    const a = (rawAgents as JsonObject)[name]
    if (!isObject(a)) { c.add(p, 'type', 'agent must be an object'); continue }
    rejectUnknownKeys(c, p, a, ['entry', 'models', 'defaultModel', 'auth'])
    const rawEntry = reqString(c, p, a, 'entry')
    const entry = rawEntry?.startsWith('./') ? rawEntry.slice(2) : rawEntry
    if (entry !== undefined) {
      const err = checkPackRelativePath(entry, ['.mjs', '.js'])
      if (err !== undefined) c.add(join(p, 'entry'), 'path', err)
    }
    const m = checkAssetModels(c, p, a)
    const auth = a['auth'] === undefined ? undefined : checkAuthSchema(c, join(p, 'auth'), a['auth'])
    // 認証の実装は named export `auth`。モデルの export は key の名前で選ぶので、同じ名前の key とは両立しない
    if (a['auth'] !== undefined && m?.models.some((x) => x.key === AUTH_EXPORT_NAME) === true) {
      c.add(join(p, 'auth'), 'export_conflict', `a model key named ${AUTH_EXPORT_NAME} cannot be used together with auth`)
    }
    if (entry !== undefined && m !== undefined) {
      agents[name] = auth === undefined
        ? { entry, models: m.models, defaultModel: m.defaultModel }
        : { entry, models: m.models, defaultModel: m.defaultModel, auth }
    }
  }
  return c.done(() => ({ version: version as string, agents }))
}
