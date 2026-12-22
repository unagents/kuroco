import { SCHEMA_VERSION, SUPPORTED_CONTRACT_VERSIONS } from './version.js'
import { checkModeV2Fields } from './v2.js'
import { KurocoError } from './errors.js'
import { checkPackRelativePath, PLUGIN_ID_PATTERN, SETTING_KEY_PATTERN, VERSION_PATTERN } from './paths.js'
import {
  IssueCollector, checkSchemaVersion, isObject, join, rejectUnknownKeys, reqArray, reqBoolean, reqObject, reqString,
  type JsonObject, type Validation,
} from './result.js'
import { checkTarget, type Target } from './target.js'

export type SettingValue = string | number | boolean
export type SettingType = 'string' | 'number' | 'boolean'

export interface SettingDef {
  type: SettingType
  default?: SettingValue
  required?: boolean
  /** 選べる値の一覧（`type` と同じ型）。指定があれば、`default` と start 時に渡す値はこの中に限る。 */
  values?: SettingValue[]
}

export interface ModeCapability {
  /**
   * モードの識別子。自由な文字列で、契約は語彙を固定しない（ホスト製品に依存しない）。
   * `start` の `mode` はこの id との完全一致だけを受け、別モードへの代替はしない。
   */
  id: string
  /** このモードで `send` を受け付けるか。 */
  send: boolean
}

export interface Capabilities {
  modes: ModeCapability[]
  /** `resumeRef` によるセッション再開に対応するか。 */
  resume: boolean
}

export interface ModelEntry {
  id: string
  displayName: string
  default?: boolean
}

export interface PluginManifest {
  schemaVersion: typeof SCHEMA_VERSION
  pluginId: string
  version: string
  contractVersion: number
  /** パック内ESMファイルへの相対パス。 */
  entrypoint: string
  capabilities: Capabilities
  targets: Target[]
  models: ModelEntry[]
  settings: Record<string, SettingDef>
}

/** パックのルート索引: pluginId → manifest相対パス。 */
export interface PackIndex {
  schemaVersion: typeof SCHEMA_VERSION
  plugins: Record<string, string>
}

const SETTING_TYPES = ['string', 'number', 'boolean'] as const

function checkSettingDef(c: IssueCollector, path: string, v: unknown): SettingDef | undefined {
  if (!isObject(v)) { c.add(path, 'type', 'setting must be an object'); return undefined }
  const before = c.issues.length
  rejectUnknownKeys(c, path, v, ['type', 'default', 'required', 'values'])
  const type = v['type']
  if (typeof type !== 'string' || !(SETTING_TYPES as readonly string[]).includes(type)) {
    c.add(join(path, 'type'), 'enum', `type must be one of ${SETTING_TYPES.join('|')}`)
  }
  if (v['default'] !== undefined && typeof v['default'] !== type) {
    c.add(join(path, 'default'), 'type', `default must be of type ${String(type)}`)
  }
  if (typeof v['default'] === 'number' && !Number.isFinite(v['default'])) {
    c.add(join(path, 'default'), 'type', 'default must be finite')
  }
  if (v['required'] !== undefined && typeof v['required'] !== 'boolean') {
    c.add(join(path, 'required'), 'type', 'required must be a boolean')
  }
  const values = v['values']
  if (values !== undefined) {
    const vp = join(path, 'values')
    if (!Array.isArray(values)) c.add(vp, 'type', 'values must be an array')
    else {
      if (values.length === 0) c.add(vp, 'empty', 'values must not be empty')
      values.forEach((x: unknown, i: number) => {
        if (typeof x !== type || (typeof x === 'number' && !Number.isFinite(x))) c.add(join(vp, i), 'type', `value must be of type ${String(type)}`)
        else if (values.indexOf(x) !== i) c.add(join(vp, i), 'duplicate', 'duplicate value')
      })
      if (v['default'] !== undefined && !values.includes(v['default'])) c.add(join(path, 'default'), 'enum', 'default must be one of values')
    }
  }
  if (c.issues.length > before) return undefined
  const d: SettingDef = { type: type as SettingType }
  if (Array.isArray(values)) d.values = [...(values as SettingValue[])]
  if (v['default'] !== undefined) d.default = v['default'] as SettingValue
  if (v['required'] !== undefined) d.required = v['required'] as boolean
  return d
}

export function validatePackIndex(input: unknown): Validation<PackIndex> {
  const c = new IssueCollector()
  if (!isObject(input)) { c.add('', 'type', 'index must be an object'); return c.done(() => undefined as never) }
  rejectUnknownKeys(c, '', input, ['schemaVersion', 'plugins'])
  checkSchemaVersion(c, input, SCHEMA_VERSION)
  const plugins = reqObject(c, '', input, 'plugins')
  const out: Record<string, string> = {}
  if (plugins) {
    const keys = Object.keys(plugins)
    if (keys.length === 0) c.add('plugins', 'empty', 'plugins must not be empty')
    for (const id of keys) {
      const p = join('plugins', id)
      if (!PLUGIN_ID_PATTERN.test(id)) c.add(p, 'plugin_id', 'invalid pluginId')
      const rel = plugins[id]
      if (typeof rel !== 'string') { c.add(p, 'type', 'manifest path must be a string'); continue }
      const err = checkPackRelativePath(rel, ['.json'])
      if (err) c.add(p, 'path', err)
      else out[id] = rel
    }
  }
  return c.done(() => ({ schemaVersion: SCHEMA_VERSION, plugins: out }))
}

export function validateManifest(input: unknown): Validation<PluginManifest> {
  const c = new IssueCollector()
  if (!isObject(input)) { c.add('', 'type', 'manifest must be an object'); return c.done(() => undefined as never) }
  rejectUnknownKeys(c, '', input, [
    'schemaVersion', 'pluginId', 'version', 'contractVersion', 'entrypoint', 'capabilities', 'targets', 'models', 'settings',
  ])
  checkSchemaVersion(c, input, SCHEMA_VERSION)
  const pluginId = reqString(c, '', input, 'pluginId')
  if (pluginId !== undefined && !PLUGIN_ID_PATTERN.test(pluginId)) c.add('pluginId', 'plugin_id', 'invalid pluginId')
  const version = reqString(c, '', input, 'version')
  if (version !== undefined && !VERSION_PATTERN.test(version)) c.add('version', 'version', 'version must be semver (x.y.z[-pre])')
  const cv = input['contractVersion']
  if (cv === undefined) c.add('contractVersion', 'required', 'contractVersion is required')
  else if (typeof cv !== 'number' || !Number.isInteger(cv) || cv < 1) c.add('contractVersion', 'type', 'contractVersion must be a positive integer')
  const entrypoint = reqString(c, '', input, 'entrypoint')
  if (entrypoint !== undefined) {
    const err = checkPackRelativePath(entrypoint, ['.js', '.mjs'])
    if (err) c.add('entrypoint', 'path', err)
  }

  const caps = reqObject(c, '', input, 'capabilities')
  const modes: ModeCapability[] = []
  let resume = false
  if (caps) {
    rejectUnknownKeys(c, 'capabilities', caps, ['modes', 'resume'])
    const r = reqBoolean(c, 'capabilities', caps, 'resume')
    if (r !== undefined) resume = r
    const arr = reqArray(c, 'capabilities', caps, 'modes')
    if (arr) {
      if (arr.length === 0) c.add('capabilities.modes', 'empty', 'modes must not be empty')
      const seen = new Set<string>()
      arr.forEach((m, i) => {
        const p = join('capabilities.modes', i)
        if (!isObject(m)) { c.add(p, 'type', 'mode must be an object'); return }
        // 契約 v2 の manifest は、モードごとに approval・question・output を宣言する（仕様 §6.7）
        rejectUnknownKeys(c, p, m, cv === 2 ? ['id', 'send', 'approval', 'question', 'output'] : ['id', 'send'])
        const extra = cv === 2 ? checkModeV2Fields(c, p, m) : undefined
        const id = reqString(c, p, m, 'id')
        const send = reqBoolean(c, p, m, 'send')
        if (id !== undefined) {
          if (seen.has(id)) c.add(join(p, 'id'), 'duplicate', `duplicate mode id: ${id}`)
          seen.add(id)
        }
        if (id !== undefined && send !== undefined) {
          if (cv !== 2) modes.push({ id, send })
          else if (extra) modes.push({ id, send, ...extra })
        }
      })
    }
  }

  const targets: Target[] = []
  const tarr = reqArray(c, '', input, 'targets')
  if (tarr) {
    if (tarr.length === 0) c.add('targets', 'empty', 'targets must not be empty')
    tarr.forEach((t, i) => {
      const v = checkTarget(c, join('targets', i), t)
      if (v) targets.push(v)
    })
  }

  const models: ModelEntry[] = []
  const marr = reqArray(c, '', input, 'models')
  if (marr) {
    if (marr.length === 0) c.add('models', 'empty', 'models must not be empty')
    const seen = new Set<string>()
    let defaults = 0
    marr.forEach((m, i) => {
      const p = join('models', i)
      if (!isObject(m)) { c.add(p, 'type', 'model must be an object'); return }
      rejectUnknownKeys(c, p, m, ['id', 'displayName', 'default'])
      const id = reqString(c, p, m, 'id')
      const displayName = reqString(c, p, m, 'displayName')
      if (m['default'] !== undefined && typeof m['default'] !== 'boolean') c.add(join(p, 'default'), 'type', 'default must be a boolean')
      if (id !== undefined) {
        if (seen.has(id)) c.add(join(p, 'id'), 'duplicate', `duplicate model id: ${id}`)
        seen.add(id)
      }
      if (m['default'] === true) defaults++
      if (id !== undefined && displayName !== undefined) {
        const e: ModelEntry = { id, displayName }
        if (typeof m['default'] === 'boolean') e.default = m['default']
        models.push(e)
      }
    })
    // 既定はちょうど1件（listModels が既定を返し、runtime は独自フォールバックをしないため）
    if (marr.length > 0 && defaults !== 1) c.add('models', 'default', 'exactly one model must be default')
  }

  const settings: Record<string, SettingDef> = {}
  const sobj = reqObject(c, '', input, 'settings')
  if (sobj) {
    for (const key of Object.keys(sobj)) {
      if (!SETTING_KEY_PATTERN.test(key)) { c.add(join('settings', key), 'setting_key', 'invalid setting key'); continue }
      const d = checkSettingDef(c, join('settings', key), sobj[key])
      if (d) settings[key] = d
    }
  }

  return c.done(() => ({
    schemaVersion: SCHEMA_VERSION,
    pluginId: pluginId as string,
    version: version as string,
    contractVersion: cv as number,
    entrypoint: entrypoint as string,
    capabilities: { modes, resume },
    targets,
    models,
    settings,
  }))
}

/** 契約版の照合。構造が正しくても、版が合わなければ「契約不一致」。 */
export function assertContractVersion(manifest: Pick<PluginManifest, 'contractVersion' | 'pluginId'>): void {
  if (!(SUPPORTED_CONTRACT_VERSIONS as readonly number[]).includes(manifest.contractVersion)) {
    throw new KurocoError('contract', 'contract_version_mismatch',
      `plugin ${manifest.pluginId} requires contract v${manifest.contractVersion}, supported v${SUPPORTED_CONTRACT_VERSIONS.join(', v')}`)
  }
}

/**
 * 型付き設定を manifest の定義で検証する。未宣言キー・型違い・必須欠落・`values` 外の値を拒否し、
 * 既定値を補う。値の代替（別の既定への置換等）はしない。
 */
export function resolveSettings(
  defs: Record<string, SettingDef>,
  given: Readonly<Record<string, unknown>> | undefined,
): Validation<Record<string, SettingValue>> {
  const c = new IssueCollector()
  const out: Record<string, SettingValue> = {}
  const g: JsonObject = given ?? {}
  for (const k of Object.keys(g)) {
    if (!Object.hasOwn(defs, k)) c.add(join('settings', k), 'unknown_key', `undeclared setting: ${k}`)
  }
  for (const [k, def] of Object.entries(defs)) {
    const v = Object.hasOwn(g, k) ? g[k] : undefined
    if (v === undefined) {
      if (def.default !== undefined) out[k] = def.default
      else if (def.required === true) c.add(join('settings', k), 'required', `${k} is required`)
      continue
    }
    if (typeof v !== def.type || (typeof v === 'number' && !Number.isFinite(v))) {
      c.add(join('settings', k), 'type', `${k} must be ${def.type}`)
      continue
    }
    if (def.values !== undefined && !def.values.includes(v as SettingValue)) {
      c.add(join('settings', k), 'enum', `${k} must be one of the declared values`)
      continue
    }
    out[k] = v as SettingValue
  }
  return c.done(() => out)
}
