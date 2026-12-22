/**
 * LoadAgent（検証用の接合）。
 *   loader.load(repo) → loader.listAgents() → agent = loader.getAgent(name) → agent.listModels() / agent.getModel(model?)
 * モデルの取得は (await import(agentFileURL))[modelName]() だけ。default export や共通の getModel ラッパーは見ない。
 * 版一覧の検証・取得（https）・gunzip・tar の展開は既存の Kuroco（packages/contract・packages/runtime）を使う。
 * 既存のパック形式（index.json と PluginManifest）は使わない。配布物の manifest は { agent, entry, models, defaultModel }。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { KurocoError, validateVersionList } from '../../../packages/contract/dist/src/index.js'
import { fetchAllowed } from '../../../packages/runtime/dist/src/fetch.js'
import { gunzipLimited, parseTar } from '../../../packages/runtime/dist/src/tar.js'

export const DEFAULT_LIMITS = Object.freeze({ maxVersionListBytes: 65536, maxArchiveBytes: 32 << 20, maxExtractedBytes: 64 << 20, maxEntries: 200 })
const HOST_RUNTIME = globalThis.Bun ? 'bun' : 'node'
const SHA256 = /^[0-9a-f]{64}$/

export class LoadError extends Error {
  constructor(code, message) { super(message); this.name = 'LoadError'; this.code = code }
}
const sha256 = (b) => createHash('sha256').update(b).digest('hex')
const toUrl = (s) => {
  if (typeof s !== 'string' || s === '') throw new LoadError('invalid_source', 'versionListUrl が無い')
  try { return /^[a-z][a-z0-9+.-]*:/i.test(s) ? new URL(s) : pathToFileURL(resolve(s)) } catch { throw new LoadError('invalid_source', '取得元の URL が不正') }
}

/** 配布物の manifest（{ agent, entry, models, defaultModel }）を検証する。 */
export function validateAgentManifest(m) {
  const bad = (msg) => new LoadError('invalid_manifest', `manifest: ${msg}`)
  if (typeof m !== 'object' || m === null || Array.isArray(m)) throw bad('object でない')
  if (typeof m.agent !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(m.agent)) throw bad('agent が不正')
  if (typeof m.entry !== 'string' || !/^(\.\/)?[A-Za-z0-9._/-]+\.mjs$/.test(m.entry) || m.entry.split('/').includes('..')) throw bad('entry が不正')
  if (!Array.isArray(m.models) || m.models.length === 0 || m.models.some((x) => typeof x !== 'string' || x === '')) throw bad('models が不正')
  if (new Set(m.models).size !== m.models.length) throw bad('models に重複がある')
  if (typeof m.defaultModel !== 'string' || !m.models.includes(m.defaultModel)) throw bad('defaultModel が models に無い')
  return { agent: m.agent, entry: m.entry, models: [...m.models], defaultModel: m.defaultModel }
}

/**
 * @param {{ storeDir: string, limits?: typeof DEFAULT_LIMITS, resolveSourceAccess?: (url: string) => unknown }} o
 * https の取得元は resolveSourceAccess が許した URL だけ（既定は全て不許可）。file: はローカル検証用。
 */
export function createLoadAgent({ storeDir, limits = DEFAULT_LIMITS, resolveSourceAccess = () => ({ allowed: false }) }) {
  const store = resolve(storeDir)
  /** @type {Map<string, any>} */
  const agents = new Map()

  async function read(url, max, what, signal) {
    if (url.protocol === 'file:') {
      let b
      try { b = readFileSync(fileURLToPath(url)) } catch (e) { throw new LoadError('fetch_failed', `${what} を読めない: ${e?.code ?? 'error'}`) }
      if (b.length > max) throw new LoadError('too_large', `${what} が上限を超えた`)
      return b
    }
    if (url.protocol === 'https:') return fetchAllowed(url.href, resolveSourceAccess, max, () => new KurocoError('fetch', 'too_large', `${what} too large`), signal)
    throw new LoadError('unsupported_source', `取得元は https: か file: だけ（${url.protocol}）`)
  }

  /**
   * 配布元（版一覧）からアセットを取得・検証・展開する。
   * @param {string | { versionListUrl: string, version?: string, expectedDigest?: string, localNodeModules?: string, signal?: AbortSignal }} repo
   */
  async function load(repo) {
    const req = typeof repo === 'string' ? { versionListUrl: repo } : repo
    const listUrl = toUrl(req?.versionListUrl)
    const raw = await read(listUrl, limits.maxVersionListBytes, '版一覧', req.signal)
    let json
    try { json = JSON.parse(raw.toString('utf8')) } catch { throw new LoadError('invalid_version_list', '版一覧が JSON でない') }
    const v = validateVersionList(json)
    if (!v.ok) throw new LoadError('invalid_version_list', v.issues.map((i) => `${i.path}: ${i.message}`).join('; '))
    const hits = v.value.versions.filter((e) =>
      e.target.os === process.platform && e.target.cpu === process.arch && (e.target.runtime === undefined || e.target.runtime === HOST_RUNTIME) &&
      (req.version === undefined || e.version === req.version))
    if (hits.length === 0) throw new LoadError('version_not_found', `この host（${process.platform}/${process.arch}/${HOST_RUNTIME}）と版${req.version ? ` ${req.version}` : ''}に合う掲載が無い`)
    if (hits.length > 1) throw new LoadError('ambiguous_version', '合う掲載が複数ある。version を指定する')
    const entry = hits[0]
    if (req.expectedDigest !== undefined && (!SHA256.test(req.expectedDigest) || req.expectedDigest !== entry.sha256)) throw new LoadError('digest_mismatch', '指定の SHA-256 が版一覧の掲載と違う')

    let archiveUrl
    try { archiveUrl = new URL(entry.archive, listUrl) } catch { throw new LoadError('invalid_version_list', 'archive の URL が不正') }
    const archive = await read(archiveUrl, limits.maxArchiveBytes, 'アーカイブ', req.signal)
    const got = sha256(archive)
    if (got !== entry.sha256) throw new LoadError('digest_mismatch', `アーカイブの SHA-256 が掲載と違う（掲載 ${entry.sha256.slice(0, 12)}… 実物 ${got.slice(0, 12)}…）`)
    const files = parseTar(await gunzipLimited(archive, limits.maxExtractedBytes), { maxExtractedBytes: limits.maxExtractedBytes, maxEntries: limits.maxEntries })

    const mf = files.find((f) => f.path === 'manifest.json')
    if (!mf) throw new LoadError('invalid_manifest', 'アーカイブの直下に manifest.json が無い')
    let mjson
    try { mjson = JSON.parse(mf.data.toString('utf8')) } catch { throw new LoadError('invalid_manifest', 'manifest.json が JSON でない') }
    const manifest = validateAgentManifest(mjson)
    if (entry.pluginIds.length !== 1 || entry.pluginIds[0] !== manifest.agent) throw new LoadError('agent_mismatch', '版一覧の pluginIds と manifest の agent が合わない')
    const entryRel = manifest.entry.replace(/^\.\//, '')
    if (!files.some((f) => f.path === entryRel)) throw new LoadError('invalid_manifest', `入口ファイルがアーカイブに無い: ${manifest.entry}`)

    // 版（SHA-256）ごとの置き場へ、書き切ってから rename で置く
    mkdirSync(join(store, 'tmp'), { recursive: true })
    const stage = mkdtempSync(join(store, 'tmp', 'stage-'))
    try {
      for (const f of files) {
        const dest = resolve(stage, f.path)
        if (!dest.startsWith(stage + sep)) throw new LoadError('unsafe_path', `展開先の外を指す: ${f.path}`)
        mkdirSync(dirname(dest), { recursive: true })
        writeFileSync(dest, f.data)
      }
      // ローカル検証だけ: 入口が bundle に含めていない依存（native addon など）を、候補の node_modules から解決させる
      if (req.localNodeModules !== undefined) {
        if (!existsSync(req.localNodeModules)) throw new LoadError('runtime_deps_missing', 'localNodeModules が無い')
        symlinkSync(resolve(req.localNodeModules), join(stage, 'node_modules'), 'dir')
      }
      const dir = join(store, 'packs', manifest.agent, `${entry.version}-${entry.sha256}`)
      mkdirSync(dirname(dir), { recursive: true })
      rmSync(dir, { recursive: true, force: true })
      renameSync(stage, dir)
      const record = {
        agent: manifest.agent, source: listUrl.href, version: entry.version, target: entry.target, sha256: entry.sha256, archive: entry.archive,
        entry: manifest.entry, models: manifest.models, defaultModel: manifest.defaultModel, dir, agentFileURL: pathToFileURL(join(dir, entryRel)).href,
        localNodeModules: req.localNodeModules !== undefined,
      }
      agents.set(manifest.agent, record)
      return publicInfo(record)
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  }

  const publicInfo = (r) => ({ agent: r.agent, source: r.source, version: r.version, target: r.target, sha256: r.sha256, archive: r.archive, entry: r.entry, models: [...r.models], defaultModel: r.defaultModel, localNodeModules: r.localNodeModules })

  function getAgent(name) {
    const r = agents.get(name)
    if (!r) throw new LoadError('agent_not_found', `ロード済みのエージェントに無い: ${name}`)
    return {
      name: r.agent,
      info: () => publicInfo(r),
      listModels: () => [...r.models],
      async getModel(model = r.defaultModel) {
        if (!r.models.includes(model)) throw new LoadError('model_not_found', `manifest の models に無い: ${model}`)
        const mod = await import(r.agentFileURL)
        const create = mod[model]
        if (typeof create !== 'function') throw new LoadError('model_export_missing', `入口がモデル名の生成関数を named export していない: ${model}`)
        return create()
      },
    }
  }

  return { load, listAgents: () => [...agents.keys()], getAgent }
}
