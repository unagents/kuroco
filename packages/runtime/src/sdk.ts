import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, unlinkSync, lstatSync, realpathSync, openSync, writeSync, closeSync, fstatSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ASSET_MANIFEST_FILE, IssueCollector, KurocoError, PLUGIN_ID_PATTERN, SHA256_PATTERN, VERSION_PATTERN,
  bindModel, checkAssetModels, checkOptions, isModelExport, isObject, isReservedName, validateAssetManifest, validateAuthSchema,
  type AgentAuthHandle, type AuthSchema, type AuthSecret, type Model, type Options,
} from '@kuroco/contract/dist/src/internal.js'
import { authHandle, readSecret, type AuthTarget } from './auth.js'
import { isObj, type ResolveSourceAccess } from './config.js'
import { checkHttpsUrl, errText, fetchAllowed } from './fetch.js'
import { publishPack } from './publish.js'
import { gunzipLimited, parseTar } from './tar.js'

export type ModelKey = string
export type ModelInfo = { key: string; value: string; contextWindow?: number }
export type AgentInfo = {
  models: readonly ModelInfo[]
  defaultModel: ModelKey
  /** 認証の窓口。宣言の無い Plugin は schema が null で、status は unsupported。 */
  auth: AgentAuthHandle
}
/** key ごとの、options を束縛済みのモデル生成関数。 */
export type AgentExports = Record<ModelKey, () => Model>

/** 配置先の基点（親 dir の絶対パス）。Kuroco は <baseDir>/.kuroco の下の agents.json と agents/ を管理する。省くと configure の値、それも無ければ起動時の作業 dir。 */
export interface PlacementOptions { baseDir?: string }

export interface LoadAgentOptions extends PlacementOptions {
  /** 配布アーカイブの SHA-256（小文字 16 進 64 桁）。アーカイブ URL を直接渡す時は必須。 */
  sha256?: string
  /** repo URL の時、リリースのどのアセットを使うかを名前で明示する。 */
  asset?: string
}

export interface SdkLimits { maxReleaseBytes: number; maxArchiveBytes: number; maxExtractedBytes: number; maxEntries: number }

/** 試験専用の差し替え。index.ts からは export しない（公開 I/F ではない）。 */
export interface TestOverrides {
  /** 取得の可否と、その URL にだけ付ける認証ヘッダー・CA。省くと既定の取得許可（anonymousAccess）。 */
  resolveSourceAccess?: ResolveSourceAccess
  /** repo URL から、現在のリリースを返す API の URL を作る。既定は GitHub の releases/latest。 */
  resolveReleaseUrl?: (repoUrl: string) => string
  limits?: Partial<SdkLimits>
  /** 認証の試行の期限（ms）。 */
  authTimeoutMs?: number
}

export interface KurocoSDK {
  /** 読み取り専用の照会。管理用 manifest を毎回読む（import はしない）。 */
  readonly agents: Readonly<Record<string, AgentInfo>>
  listAgents(): string[]
  createAgent(name: string, options: Options): Promise<AgentExports>
  loadAgent(url: string, options?: LoadAgentOptions): Promise<void>
  removeAgent(name: string, placement?: PlacementOptions): Promise<void>
  /** 配置先の基点（親 dir の絶対パス）を替える。配置先は <baseDir>/.kuroco。 */
  configure(baseDir: string): void
}

interface RegisteredAgent { source: string; version: string; sha256: string; entry: string; models: ModelInfo[]; defaultModel: string; auth?: AuthSchema }
interface Config { manifestPath: string; agentsDir: string; resolveSourceAccess: ResolveSourceAccess | undefined; resolveReleaseUrl: (repoUrl: string) => string; limits: SdkLimits; authTimeoutMs: number }

/** 認証の試行の既定の期限。 */
const AUTH_TIMEOUT_MS = 10 * 60 * 1000
/** Framework が export に付ける束縛の入口（bindModel が使う）。これを持たない旧 Framework の export は、束縛なしで生成する。 */
const MODEL_BIND = Symbol.for('kuroco.framework.modelBind')

const LIMIT_KEYS = ['maxReleaseBytes', 'maxArchiveBytes', 'maxExtractedBytes', 'maxEntries'] as const
const NL = String.fromCharCode(10)
const LOCK_WAIT_MS = 10000

const bad = (code: string, m: string): KurocoError => new KurocoError('unsupported', code, m)
const invalidRegistry = (m: string): KurocoError => new KurocoError('contract', 'invalid_registry', `management manifest: ${m}`)
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)
const isArchiveName = (s: string): boolean => s.endsWith('.tar.gz') || s.endsWith('.tgz')

/** GitHub の repo URL から、現在のリリースを返す API の URL を作る。 */
export function githubLatestReleaseUrl(repoUrl: string): string {
  const u = new URL(repoUrl)
  const seg = u.pathname.split('/').filter((s) => s !== '')
  const repo = seg[1]?.endsWith('.git') ? seg[1].slice(0, -4) : seg[1]
  if (u.hostname !== 'github.com' || seg.length !== 2 || seg[0] === undefined || repo === undefined || repo === '') {
    throw bad('unsupported_source', 'url must be https://github.com/<owner>/<repo> or an archive URL (.tar.gz/.tgz); a repo URL on another host is not supported')
  }
  return `https://api.github.com/repos/${seg[0]}/${repo}/releases/latest`
}

function keysOf(v: unknown, what: string, known: readonly string[]): Record<string, unknown> {
  if (v === undefined) return {}
  if (!isObj(v) || Array.isArray(v)) throw bad('invalid_config', `${what} must be an object`)
  for (const k of Object.keys(v)) if (!known.includes(k)) throw bad('invalid_config', `unknown ${what} key: ${k}`)
  return v
}
function absPath(v: unknown, what: string): string {
  if (typeof v !== 'string' || !isAbsolute(v)) throw bad('invalid_config', `${what} must be an absolute path`)
  return v
}

/** 配置先の導出。既定・configure・loadAgent・removeAgent のすべてがこれを通る。 */
function placeOf(baseDir: unknown): { manifestPath: string; agentsDir: string } {
  const root = join(absPath(baseDir, 'baseDir'), '.kuroco')
  return { manifestPath: join(root, 'agents.json'), agentsDir: join(root, 'agents') }
}

const GITHUB_ASSET_HOSTS: readonly string[] = ['objects.githubusercontent.com', 'release-assets.githubusercontent.com']

/** GitHub の repo URL から、その repo のリリース asset の URL の接頭辞（小文字）を作る。GitHub の repo でなければ undefined。 */
function githubDownloadPrefix(source: URL): string | undefined {
  const seg = source.pathname.split('/').filter((s) => s !== '')
  const owner = seg[0]
  const name = seg[1]
  if (source.hostname !== 'github.com' || owner === undefined || name === undefined) return undefined
  return ('https://github.com/' + owner + '/' + (name.endsWith('.git') ? name.slice(0, -4) : name) + '/releases/download/').toLowerCase()
}

/**
 * 既定の取得許可。匿名（認証ヘッダー・CA を付けない）で、loadAgent に渡された URL から決まる範囲だけを許す:
 * 渡された URL そのもの、allow で足した URL（リリース API と、検査済みの asset）、渡された URL が github.com の時の GitHub の asset 配信 host。
 * それ以外（別の URL への redirect を含む）は拒否する。index.ts からは export しない。
 */
export function anonymousAccess(source: URL): { resolve: ResolveSourceAccess; allow: (url: string) => void } {
  const exact = new Set<string>([source.href])
  const github = source.hostname === 'github.com'
  return {
    allow: (url) => { exact.add(checkHttpsUrl(url).href) },
    resolve: (raw) => {
      const u = new URL(raw)
      const ok = exact.has(u.href) || (github && u.protocol === 'https:' && GITHUB_ASSET_HOSTS.includes(u.hostname))
      return ok ? { allowed: true } : { allowed: false }
    },
  }
}

function parseRegistry(raw: string): Map<string, RegisteredAgent> {
  let json: unknown
  try { json = JSON.parse(raw) } catch { throw invalidRegistry('not valid JSON') }
  if (!isObject(json) || json['schemaVersion'] !== 1 || !isObject(json['agents'])) throw invalidRegistry('schemaVersion 1 and agents are required')
  const out = new Map<string, RegisteredAgent>()
  for (const [name, v] of Object.entries(json['agents'])) {
    if (!PLUGIN_ID_PATTERN.test(name) || isReservedName(name) || !isObject(v)) throw invalidRegistry(`invalid agent: ${name}`)
    for (const k of Object.keys(v)) {
      if (!['source', 'version', 'sha256', 'entry', 'models', 'defaultModel', 'auth'].includes(k)) throw invalidRegistry(`${name}: unknown key ${k}`)
    }
    const m = checkAssetModels(new IssueCollector(), name, v)
    const { source, version, sha256, entry } = v
    if (m === undefined || typeof source !== 'string' || typeof version !== 'string' || !VERSION_PATTERN.test(version)
      || typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256) || typeof entry !== 'string' || !isAbsolute(entry)) {
      throw invalidRegistry(`invalid agent: ${name}`)
    }
    const auth = v['auth'] === undefined ? undefined : validateAuthSchema(v['auth'])
    if (auth !== undefined && !auth.ok) throw invalidRegistry(`${name}: invalid auth`)
    const base = { source, version, sha256, entry, models: m.models, defaultModel: m.defaultModel }
    out.set(name, auth === undefined ? base : { ...base, auth: auth.value })
  }
  return out
}

/** 管理用 manifest を読む。cache しない（登録・削除・別プロセスの更新の後に古い台帳を返さない）。無ければ空。 */
function readRegistry(manifestPath: string): Map<string, RegisteredAgent> {
  let raw: string
  try { raw = readFileSync(manifestPath, 'utf8') } catch (e) {
    if ((e as NodeJS.ErrnoException | null)?.code === 'ENOENT') return new Map()
    throw new KurocoError('load', 'registry_unreadable', errText(e), { cause: e })
  }
  return parseRegistry(raw)
}

/** 一時 file へ書き切ってから rename で置き換える。 */
function writeRegistry(manifestPath: string, reg: Map<string, RegisteredAgent>): void {
  const agents: Record<string, RegisteredAgent> = {}
  for (const name of [...reg.keys()].sort()) agents[name] = reg.get(name) as RegisteredAgent
  const tmp = `${manifestPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, agents }, null, 2) + NL, { mode: 0o644, flag: 'wx' })
    renameSync(tmp, manifestPath)
  } catch (e) {
    try { rmSync(tmp, { force: true }) } catch { /* 残っても台帳には影響しない */ }
    throw new KurocoError('fetch', 'store_write_failed', errText(e), { cause: e })
  }
}

/**
 * 台帳の読み→変更→書きを、他の登録・削除（別プロセスを含む）と直列にする。
 * lock は排他作成（wx）の file で、中身は所有者の token。時刻では奪わない: 止まっていた所有者が再開して
 * 台帳を書く余地を残さないため、待ち時間を越えたら registry_locked で失敗する（fail closed）。
 * 落ちたプロセスが残した lock は自動では外さない。エラーの文面に lock の path と所有者を出す。
 * 手で消してよいのは、所有者（token の先頭の pid のプロセス）が確実に終了していると確かめた時だけ。
 * 動いている所有者の lock を消すと、その所有者の書き込みと次の更新が重なり、登録を失い得る。
 */
async function withLock<T>(manifestPath: string, fn: () => T): Promise<T> {
  const lock = `${manifestPath}.lock`
  try { mkdirSync(dirname(manifestPath), { recursive: true }) } catch (e) {
    throw new KurocoError('fetch', 'store_write_failed', errText(e), { cause: e })
  }
  const token = `${process.pid}.${randomBytes(12).toString('hex')}`
  const deadline = Date.now() + LOCK_WAIT_MS
  let fd = -1
  for (;;) {
    try { fd = openSync(lock, 'wx', 0o644); break } catch (e) {
      if ((e as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw new KurocoError('fetch', 'store_write_failed', errText(e), { cause: e })
      if (Date.now() > deadline) {
        let owner = 'unknown'
        try { owner = readFileSync(lock, 'utf8').trim() || 'unknown' } catch { /* 読めない lock（旧形式の dir など）も奪わない */ }
        throw new KurocoError('fetch', 'registry_locked', `management manifest is locked by another update (owner ${owner}); remove ${lock} only after confirming that the owning process (the pid before the dot) has exited`)
      }
      await new Promise<void>((r) => { setTimeout(r, 20) })
    }
  }
  try {
    try { writeSync(fd, token + NL) } catch (e) { throw new KurocoError('fetch', 'store_write_failed', errText(e), { cause: e }) }
    return fn()
  } finally {
    // 自分が排他作成した file（開いたままの fd と同じ inode）の時だけ外す。中身の token は診断用で、解放の根拠にしない
    // （読んでから消すまでの間に差し替わった他者の lock を消さない。fd を開いている間は、その inode は再利用されない）
    try {
      const mine = fstatSync(fd)
      const cur = lstatSync(lock)
      if (cur.isFile() && cur.dev === mine.dev && cur.ino === mine.ino) unlinkSync(lock)
    } catch { /* 残れば次の更新は registry_locked で止まる */ }
    try { closeSync(fd) } catch { /* 閉じられなくても台帳には影響しない */ }
  }
}

interface ReleaseAsset { name: string; url: string; digest?: string }
function parseRelease(buf: Buffer): ReleaseAsset[] {
  let json: unknown
  try { json = JSON.parse(buf.toString('utf8')) } catch { throw new KurocoError('contract', 'invalid_release', 'release is not valid JSON') }
  const assets = isObj(json) ? json['assets'] : undefined
  if (!Array.isArray(assets)) throw new KurocoError('contract', 'invalid_release', 'release has no assets')
  const out: ReleaseAsset[] = []
  for (const a of assets as unknown[]) {
    if (!isObj(a)) continue
    const name = a['name']
    const url = a['browser_download_url']
    const digest = a['digest']
    if (typeof name !== 'string' || typeof url !== 'string') continue
    out.push(typeof digest === 'string' ? { name, url, digest } : { name, url })
  }
  return out
}

/**
 * 台帳の entry を import してよいか確かめる。台帳の絶対 path だけを信用しない:
 * 配置先（agentsDir）の digest の dir の下に在り、途中に link が無く、通常 file である事を import の前に毎回確かめる。
 */
function checkTrustedEntry(agentsDir: string, name: string, a: RegisteredAgent): void {
  const untrusted = (why: string, cause?: unknown): KurocoError => new KurocoError('load', 'entry_untrusted', `${name}: ${why}`, { cause })
  const root = join(agentsDir, a.sha256)
  const rel = relative(root, a.entry)
  if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || join(root, rel) !== a.entry) {
    throw untrusted('entry is not under the digest directory of agentsDir')
  }
  let ok: boolean
  try {
    ok = lstatSync(root).isDirectory() && lstatSync(a.entry).isFile() && realpathSync(a.entry) === join(realpathSync(root), rel)
  } catch (e) { throw untrusted(errText(e), e) }
  if (!ok) throw untrusted('entry or a directory above it is a link, or entry is not a regular file')
}

function createSdk(): { sdk: KurocoSDK; setTestOverrides: (config: TestOverrides | null) => void } {
  let cfg: Config = {
    // 既定の配置先は、起動時（この module の読み込み時）の作業 dir の下の .kuroco
    ...placeOf(process.cwd()),
    // undefined = 既定の取得許可（anonymousAccess）。替えられるのは、この instance を作った側が受け取る setTestOverrides だけ（公開 singleton では捨てる）
    resolveSourceAccess: undefined,
    resolveReleaseUrl: githubLatestReleaseUrl,
    limits: { maxReleaseBytes: 1 << 20, maxArchiveBytes: 256 * (1 << 20), maxExtractedBytes: 1024 * (1 << 20), maxEntries: 20000 },
    authTimeoutMs: AUTH_TIMEOUT_MS,
  }
  const initial = cfg
  /** 進行中の認証試行（配置先 + agent ごとに 1 つ）。この SDK instance で 1 つ。 */
  const attempts = new Map<string, symbol>()

  function placement(c: Config, o: Record<string, unknown>): { manifestPath: string; agentsDir: string } {
    return o['baseDir'] === undefined ? { manifestPath: c.manifestPath, agentsDir: c.agentsDir } : placeOf(o['baseDir'])
  }

  /** 取得元と digest の対応を決める。アーカイブ URL は digest の明示が要る。repo URL は現在のリリースから対象アセットを 1 つに決める。 */
  async function resolveArchive(c: Config, source: URL, o: Record<string, unknown>, resolve: ResolveSourceAccess, anon: { allow: (url: string) => void } | undefined): Promise<{ url: string; sha256: string }> {
    const want = o['sha256']
    if (want !== undefined && (typeof want !== 'string' || !SHA256_PATTERN.test(want))) throw bad('invalid_request', 'sha256 must be 64 lowercase hex')
    const assetName = o['asset']
    if (assetName !== undefined && typeof assetName !== 'string') throw bad('invalid_request', 'asset must be a string')
    if (isArchiveName(source.pathname)) {
      if (assetName !== undefined) throw bad('invalid_request', 'asset is only for a repo URL')
      if (want === undefined) throw new KurocoError('integrity', 'digest_required', 'sha256 is required for an archive URL')
      return { url: source.href, sha256: want }
    }
    const releaseUrl = c.resolveReleaseUrl(source.href)
    if (typeof releaseUrl !== 'string') throw bad('invalid_config', 'resolveReleaseUrl must return a string')
    anon?.allow(releaseUrl)
    const body = await fetchAllowed(releaseUrl, resolve, c.limits.maxReleaseBytes,
      () => new KurocoError('fetch', 'release_too_large', 'release description exceeds size limit'))
    const archives = parseRelease(body).filter((a) => isArchiveName(a.name))
    const token = `${process.platform}-${process.arch}`
    const picked = assetName !== undefined ? archives.filter((a) => a.name === assetName) : archives.filter((a) => a.name.includes(token))
    if (picked.length === 0) {
      throw bad('asset_not_found', assetName !== undefined ? `release has no asset named ${assetName}` : `release has no archive for ${token}; name one with the asset option`)
    }
    const one = picked[0]
    if (picked.length > 1 || one === undefined) throw bad('asset_ambiguous', `release has ${picked.length} archives for ${token}; name one with the asset option`)
    if (anon !== undefined) {
      // 既定の取得許可では、リリースが返した asset の URL を、その repo の release download に限って許す
      const prefix = githubDownloadPrefix(source)
      if (prefix === undefined || !one.url.toLowerCase().startsWith(prefix)) throw new KurocoError('contract', 'invalid_release', 'asset URL is not a release download of the repository')
      anon.allow(one.url)
    }
    const listed = one.digest !== undefined && one.digest.startsWith('sha256:') ? one.digest.slice(7) : undefined
    if (listed !== undefined && !SHA256_PATTERN.test(listed)) throw new KurocoError('contract', 'invalid_release', 'asset digest is not a SHA-256')
    if (want !== undefined && listed !== undefined && want !== listed) throw new KurocoError('integrity', 'digest_mismatch', 'sha256 differs from the digest of the release asset')
    const sha256 = want ?? listed
    if (sha256 === undefined) throw new KurocoError('integrity', 'digest_required', 'the release asset has no digest; pass sha256')
    return { url: one.url, sha256 }
  }

  /** 入口を検査してから import する（認証の実装の読み込み用。createAgent と同じ検査）。 */
  async function importEntry(c: Config, name: string, a: RegisteredAgent): Promise<Record<string, unknown>> {
    checkTrustedEntry(c.agentsDir, name, a)
    let mod: Record<string, unknown>
    try { mod = await import(pathToFileURL(a.entry).href) as Record<string, unknown> } catch (e) {
      throw new KurocoError('load', 'import_failed', errText(e), { cause: e })
    }
    checkTrustedEntry(c.agentsDir, name, a)
    return mod
  }

  /** 認証の対象。照会した時点の配置先に固定し、台帳は使うたびに読み直す。 */
  function authTarget(c: Config, name: string): AuthTarget {
    return {
      key: c.manifestPath + NL + name,
      name,
      manifestPath: c.manifestPath,
      timeoutMs: c.authTimeoutMs,
      lookup: () => {
        const a = readRegistry(c.manifestPath).get(name)
        if (a === undefined) throw bad('unknown_agent', `agent is not registered: ${name}`)
        return { source: a.source, schema: a.auth ?? null, load: () => importEntry(c, name, a) }
      },
    }
  }

  function infoOf(c: Config, name: string, a: RegisteredAgent): AgentInfo {
    return Object.freeze({
      models: Object.freeze(a.models.map((m) => Object.freeze({ ...m }))),
      defaultModel: a.defaultModel,
      auth: authHandle(authTarget(c, name), a.auth ?? null, attempts),
    })
  }

  const sdk: KurocoSDK = {
    get agents(): Readonly<Record<string, AgentInfo>> {
      const out = Object.create(null) as Record<string, AgentInfo>
      for (const [name, a] of readRegistry(cfg.manifestPath)) out[name] = infoOf(cfg, name, a)
      return Object.freeze(out)
    },

    listAgents(): string[] {
      return [...readRegistry(cfg.manifestPath).keys()].sort()
    },

    /** 入口を動的 import し、manifest の各モデルの named export を検査して、options を束縛した生成関数を返す。 */
    async createAgent(name: string, options: Options): Promise<AgentExports> {
      const c = cfg
      if (typeof name !== 'string') throw bad('invalid_request', 'agent name must be a string')
      const bound = checkOptions(options)
      const a = readRegistry(c.manifestPath).get(name)
      if (a === undefined) throw bad('unknown_agent', `agent is not registered: ${name}`)
      checkTrustedEntry(c.agentsDir, name, a)
      let mod: Record<string, unknown>
      try { mod = await import(pathToFileURL(a.entry).href) as Record<string, unknown> } catch (e) {
        throw new KurocoError('load', 'import_failed', errText(e), { cause: e })
      }
      // 検査から import までの間に差し替えられた入口（link・逸脱）がこの時点で残っていれば、生成関数を返さずに失敗にする。
      // これは検出で、防止ではない: 差し替えられた code の最上位は import の時点で既に実行されている。中身の書き換えも検出しない（配置先へ書ける主体が信頼の境界）
      checkTrustedEntry(c.agentsDir, name, a)
      const out = Object.create(null) as AgentExports
      // 保護 store の読み取りは、この agent（配置先・名前・配布元）に固定して、生成する model instance ごとに束縛する。export・module へは持たせない
      const host = Object.freeze({ credential: async (): Promise<AuthSecret | null> => readSecret(c.manifestPath, name, a.source) })
      for (const m of a.models) {
        // export は key の名前だけで選ぶ。value（実モデル名）の export へは代替しない。別名もそれぞれ自分の key の export が要る
        const exp = hasOwn(mod, m.key) ? mod[m.key] : undefined
        if (!isModelExport(exp)) {
          throw new KurocoError('contract', 'invalid_export', `${name}: the export for model ${JSON.stringify(m.key)} is missing or was not created with defineModel`)
        }
        const bindable = typeof (exp as unknown as Record<symbol, unknown>)[MODEL_BIND] === 'function'
        out[m.key] = bindable ? () => bindModel(exp, bound, host) : () => exp(bound)
      }
      return Object.freeze(out)
    },

    /** 取得 → 実バイトの検証 → 展開物の検査 → 配置 → 管理用 manifest への merge。plugin のコードは import しない。 */
    async loadAgent(url: string, options?: LoadAgentOptions): Promise<void> {
      const c = cfg
      const o = keysOf(options, 'loadAgent option', ['baseDir', 'sha256', 'asset'])
      const place = placement(c, o)
      if (typeof url !== 'string') throw bad('invalid_request', 'url must be a string')
      const src = checkHttpsUrl(url)
      if (src.hash !== '' || src.search !== '') throw bad('invalid_request', 'query and fragment in url are not allowed')
      const source = src.href
      // 取得の可否: 既定は anonymousAccess（この呼び出しの URL から決まる範囲・匿名）。試験専用の差し替えがあればそれを使う
      const anon = anonymousAccess(src)
      const resolve: ResolveSourceAccess = c.resolveSourceAccess ?? anon.resolve
      const archive = await resolveArchive(c, src, o, resolve, c.resolveSourceAccess === undefined ? anon : undefined)
      const buf = await fetchAllowed(archive.url, resolve, c.limits.maxArchiveBytes,
        () => new KurocoError('fetch', 'archive_too_large', 'archive exceeds size limit'))
      if (createHash('sha256').update(buf).digest('hex') !== archive.sha256) throw new KurocoError('integrity', 'sha256_mismatch', 'archive SHA-256 mismatch')
      const tar = await gunzipLimited(buf, c.limits.maxExtractedBytes + c.limits.maxEntries * 1024 + 20480)
      const files = parseTar(tar, c.limits)
      const byPath = new Map(files.map((f) => [f.path, f.data]))
      const rawManifest = byPath.get(ASSET_MANIFEST_FILE)
      if (rawManifest === undefined) throw new KurocoError('contract', 'manifest_missing', `${ASSET_MANIFEST_FILE} not found in the asset`)
      let json: unknown
      try { json = JSON.parse(rawManifest.toString('utf8')) } catch { throw new KurocoError('contract', 'invalid_manifest', `${ASSET_MANIFEST_FILE} is not valid JSON`) }
      const v = validateAssetManifest(json)
      if (!v.ok) throw new KurocoError('contract', 'invalid_manifest', v.issues.map((i) => `${i.path}:${i.code}`).join(', '))
      const manifest = v.value
      const names = Object.keys(manifest.agents)
      for (const name of names) {
        if (!byPath.has((manifest.agents[name] as { entry: string }).entry)) throw new KurocoError('contract', 'entrypoint_missing', `entry not found for ${name}`)
      }
      // 配置先は digest ごと。更新しても、実行中のセッションが参照している前の版の file は残る
      const dir = join(place.agentsDir, archive.sha256)
      const placed = (): boolean => files.every((f) => { try { return readFileSync(join(dir, f.path)).equals(f.data) } catch { return false } })
      const exists = existsSync(dir)
      if (!(exists && placed())) publishPack(place.agentsDir, files, dir, exists, placed)
      await withLock(place.manifestPath, () => {
        const reg = readRegistry(place.manifestPath)
        for (const name of names) {
          const cur = reg.get(name)
          if (cur !== undefined && cur.source !== source) {
            throw bad('agent_name_taken', `agent name ${name} is already registered from another source`)
          }
        }
        // 同じ配布元の更新: 新しいアセットに無くなったエージェントは台帳から外す
        for (const [name, cur] of reg) if (cur.source === source && !hasOwn(manifest.agents, name)) reg.delete(name)
        for (const name of names) {
          const a = manifest.agents[name] as { entry: string; models: ModelInfo[]; defaultModel: string; auth?: AuthSchema }
          const next = { source, version: manifest.version, sha256: archive.sha256, entry: join(dir, a.entry), models: a.models, defaultModel: a.defaultModel }
          // 認証の宣言は台帳へ写す（import せずに照会できるようにする）。秘密は台帳へ書かない
          reg.set(name, a.auth === undefined ? next : { ...next, auth: a.auth })
        }
        writeRegistry(place.manifestPath, reg)
      })
    },

    /** 台帳から定義を消す。配置済みの file は消さない（同じアセットの他のエージェントと、実行中のセッションが使う）。 */
    async removeAgent(name: string, options?: PlacementOptions): Promise<void> {
      const place = placement(cfg, keysOf(options, 'removeAgent option', ['baseDir']))
      if (typeof name !== 'string') throw bad('invalid_request', 'agent name must be a string')
      await withLock(place.manifestPath, () => {
        const reg = readRegistry(place.manifestPath)
        if (!reg.delete(name)) throw bad('unknown_agent', `agent is not registered: ${name}`)
        writeRegistry(place.manifestPath, reg)
      })
    },

    configure(baseDir: string): void {
      cfg = { ...cfg, ...placeOf(baseDir) }
    },
  }

  /** 試験専用（自己署名の fixture 用）: 取得の可否・リリース URL の解決・容量制限を差し替える。null で既定へ戻す。index.ts からは export しない。 */
  function setTestOverrides(config: TestOverrides | null): void {
    if (config === null) { cfg = { ...cfg, resolveSourceAccess: initial.resolveSourceAccess, resolveReleaseUrl: initial.resolveReleaseUrl, limits: { ...initial.limits }, authTimeoutMs: initial.authTimeoutMs }; return }
    const o = keysOf(config, 'config', ['resolveSourceAccess', 'resolveReleaseUrl', 'limits', 'authTimeoutMs'])
    const next: Config = { ...cfg, limits: { ...cfg.limits } }
    for (const k of ['resolveSourceAccess', 'resolveReleaseUrl'] as const) {
      const f = o[k]
      if (f === undefined) continue
      if (typeof f !== 'function') throw bad('invalid_config', `${k} must be a function`)
      if (k === 'resolveSourceAccess') next.resolveSourceAccess = f as ResolveSourceAccess
      else next.resolveReleaseUrl = f as (repoUrl: string) => string
    }
    const limits = keysOf(o['limits'], 'limits', LIMIT_KEYS)
    for (const k of LIMIT_KEYS) {
      const n = limits[k]
      if (n === undefined) continue
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) throw bad('invalid_config', `limits.${k} must be a finite positive integer`)
      next.limits[k] = n
    }
    const t = o['authTimeoutMs']
    if (t !== undefined) {
      if (typeof t !== 'number' || !Number.isSafeInteger(t) || t <= 0) throw bad('invalid_config', 'authTimeoutMs must be a finite positive integer')
      next.authTimeoutMs = t
    }
    cfg = next
  }
  return { sdk: Object.freeze(sdk), setTestOverrides }
}

/** 利用側の入口（singleton）。import しただけでは通信も plugin のコードの実行もしない。 */
// 差し替え関数（setTestOverrides）は受け取らずに捨てる。公開 singleton の取得許可・リリース URL の解決・容量制限は、どの export からも替えられない
const sdk: KurocoSDK = createSdk().sdk

/**
 * 試験専用（自己署名の fixture 用）: 公開 singleton とは別の SDK instance と、その instance だけに効く差し替えを作る。
 * 公開 singleton（kuroco）の設定には触れない。index.ts からは export しない（公開 I/F ではない）。
 */
export function createIsolatedSdkForTest(): { sdk: KurocoSDK; setTestOverrides: (config: TestOverrides | null) => void } { return createSdk() }

/** 利用側の静的入口。インスタンス化はできない。import しただけでは通信も plugin のコードの実行もしない。 */
export class kuroco {
  private constructor() { throw new KurocoError('unsupported', 'not_constructible', 'kuroco is a static entry and cannot be instantiated') }
  /** 読み取り専用の照会。管理用 manifest を毎回読む（import はしない）。 */
  static get agents(): Readonly<Record<string, AgentInfo>> { return sdk.agents }
  static listAgents(): string[] { return sdk.listAgents() }
  static createAgent(name: string, options: Options): Promise<AgentExports> { return sdk.createAgent(name, options) }
  static loadAgent(url: string, options?: LoadAgentOptions): Promise<void> { return sdk.loadAgent(url, options) }
  static removeAgent(name: string, placement?: PlacementOptions): Promise<void> { return sdk.removeAgent(name, placement) }
  static configure(baseDir: string): void { sdk.configure(baseDir) }
}
Object.freeze(kuroco.prototype)
Object.freeze(kuroco)
