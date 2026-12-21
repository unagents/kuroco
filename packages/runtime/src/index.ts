import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  IssueCollector, KurocoError, SHA256_PATTERN, VERSION_PATTERN, assertContractVersion, checkTarget, pluginInfoFromManifest,
  resolveSettings, targetKey, validateAgentInstanceShape, validateAgentPluginShape, validateRunHandleShape, validateVersionList,
  type Agent, type AgentInstance, type AgentPlugin, type AvailableVersion, type CreateAgentOptions, type HostDeps, type Kuroco,
  type ModelInfo, type PluginManifest, type PluginSource, type PrepareRequest, type PreparedInfo, type PreparedPlugin,
  type PreparedRef, type RunHandle, type StartRequest, type Target, type VersionList,
} from '@kuroco/contract'
import { isObj, validateOptions, type KurocoOptions } from './config.js'
import { aborted, checkHttpsUrl, errText, fetchAllowed } from './fetch.js'
import { detectHostTarget, hostSupports } from './host.js'
import { issuesText, validatePack, type ValidatedPack } from './pack.js'
import { createRun } from './run.js'
import { gunzipLimited, parseTar, type PackFile } from './tar.js'

export type { KurocoOptions, ResolveSourceAccess, SourceAccess, StoreConfig, StoreLimits } from './config.js'
export { detectHostTarget } from './host.js'

interface Prepared {
  dir: string
  info: PreparedInfo
  manifests: Map<string, PluginManifest>
}

interface Job { ac: AbortController; waiters: number; promise: Promise<Prepared> }

interface PrepareArgs { url: string; version: string; target: Target; expectedDigest?: string; signal?: AbortSignal }

const badRequest = (m: string): KurocoError => new KurocoError('unsupported', 'invalid_request', m)

function sourceUrl(source: unknown): string {
  if (!isObj(source) || typeof source['versionListUrl'] !== 'string') throw badRequest('source.versionListUrl is required')
  const u = checkHttpsUrl(source['versionListUrl'])
  if (u.hash !== '') throw badRequest('fragment in versionListUrl is not allowed')
  return u.href
}

function checkPrepare(req: unknown): PrepareArgs {
  if (!isObj(req)) throw badRequest('prepare request must be an object')
  const url = sourceUrl(req['source'])
  const version = req['version']
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) throw badRequest('version must be an exact version (x.y.z[-pre])')
  const c = new IssueCollector()
  const target = checkTarget(c, 'target', req['target'])
  if (!target) throw badRequest(`invalid target: ${issuesText(c.issues)}`)
  const out: PrepareArgs = { url, version, target }
  const d = req['expectedDigest']
  if (d !== undefined) {
    if (typeof d !== 'string' || !SHA256_PATTERN.test(d)) throw badRequest('expectedDigest must be 64 lowercase hex')
    out.expectedDigest = d
  }
  const s = req['signal']
  if (s !== undefined) out.signal = s as AbortSignal
  return out
}

/**
 * Kuroco のホスト向け入口。呼んだだけではネットワーク通信もプラグインコードの実行もしない。
 * 取得先解決・ストア・ロードキャッシュ・実行管理はこのインスタンスが持つ（暗黙グローバルなし）。
 */
export function createKuroco(options: KurocoOptions): Kuroco {
  const opt = validateOptions(options)
  const limits = opt.store.limits
  const host = detectHostTarget()
  const refs = new WeakMap<object, Prepared>()
  const inflight = new Map<string, Job>()
  const loads = new Map<string, Promise<AgentPlugin>>()
  const activeRuns = new Set<symbol>()
  const log = (level: 'debug' | 'info' | 'warn' | 'error', message: string): void => {
    try { opt.log({ level, message }) } catch { /* ログの失敗で処理を止めない */ }
  }

  async function fetchList(url: string, signal?: AbortSignal): Promise<VersionList> {
    const body = await fetchAllowed(url, opt.resolveSourceAccess, limits.maxVersionListBytes,
      () => new KurocoError('fetch', 'version_list_too_large', 'version list exceeds size limit'), signal)
    let json: unknown
    try { json = JSON.parse(body.toString('utf8')) } catch { throw new KurocoError('contract', 'invalid_version_list', 'version list is not valid JSON') }
    const v = validateVersionList(json)
    if (!v.ok) throw new KurocoError('contract', 'invalid_version_list', issuesText(v.issues))
    return v.value
  }

  function publish(files: PackFile[], dir: string): void {
    const tmpRoot = join(opt.store.dir, 'tmp')
    let stage: string | undefined
    try {
      mkdirSync(tmpRoot, { recursive: true })
      stage = mkdtempSync(join(tmpRoot, 'stage-'))
      for (const f of files) {
        const p = join(stage, f.path)
        mkdirSync(dirname(p), { recursive: true })
        writeFileSync(p, f.data, { mode: 0o644, flag: 'wx' })
      }
      mkdirSync(dirname(dir), { recursive: true })
      try { renameSync(stage, dir) } catch (e) {
        if (!existsSync(dir)) throw e // 既に在るなら、同じキーを別の準備が先に公開した
      }
    } catch (e) {
      throw new KurocoError('integrity', 'store_write_failed', errText(e), { cause: e })
    } finally {
      if (stage !== undefined) rmSync(stage, { recursive: true, force: true })
    }
  }

  async function doPrepare(a: PrepareArgs, signal: AbortSignal): Promise<Prepared> {
    const list = await fetchList(a.url, signal)
    const tkey = targetKey(a.target)
    const entry = list.versions.find((e) => e.version === a.version && targetKey(e.target) === tkey)
    if (!entry) throw new KurocoError('unsupported', 'version_not_found', `no entry for ${a.version} @ ${tkey}`)
    if (a.expectedDigest !== undefined && a.expectedDigest !== entry.sha256) {
      throw new KurocoError('integrity', 'digest_mismatch', 'expectedDigest differs from the digest in the version list')
    }
    const sha256 = entry.sha256
    const dir = join(opt.store.dir, 'packs', a.version, tkey.replaceAll('/', '+'), sha256)
    const want = { version: a.version, target: a.target, pluginIds: entry.pluginIds }
    let pack: ValidatedPack
    if (existsSync(dir)) {
      try {
        pack = validatePack((rel) => { try { return readFileSync(join(dir, rel)) } catch { return undefined } }, want)
      } catch (e) {
        throw new KurocoError('integrity', 'store_corrupt', `stored pack failed validation: ${errText(e)}`, { cause: e })
      }
    } else {
      const archiveUrl = new URL(entry.archive, a.url).href
      const buf = await fetchAllowed(archiveUrl, opt.resolveSourceAccess, limits.maxArchiveBytes,
        () => new KurocoError('integrity', 'archive_too_large', 'archive exceeds size limit'), signal)
      const got = createHash('sha256').update(buf).digest('hex')
      if (got !== sha256) throw new KurocoError('integrity', 'sha256_mismatch', 'archive SHA-256 mismatch')
      const tar = await gunzipLimited(buf, limits.maxExtractedBytes + limits.maxEntries * 1024 + 20480)
      const files = parseTar(tar, limits)
      const map = new Map(files.map((f) => [f.path, f.data]))
      pack = validatePack((rel) => map.get(rel), want)
      if (signal.aborted) throw aborted()
      publish(files, dir)
      log('info', `prepared ${a.version} @ ${tkey}`)
    }
    const info: PreparedInfo = {
      source: { versionListUrl: a.url },
      version: a.version,
      target: { ...a.target },
      sha256,
      plugins: [...pack.manifests.values()].map(pluginInfoFromManifest),
    }
    return { dir, info, manifests: pack.manifests }
  }

  function resolveRef(ref: unknown): Prepared {
    const p = typeof ref === 'object' && ref !== null ? refs.get(ref) : undefined
    if (!p) throw new KurocoError('contract', 'invalid_ref', 'ref was not issued by this Kuroco instance')
    return p
  }

  function manifestOf(p: Prepared, pluginId: unknown): PluginManifest {
    const m = typeof pluginId === 'string' ? p.manifests.get(pluginId) : undefined
    if (!m) throw new KurocoError('unsupported', 'unknown_plugin', `pluginId not in prepared pack: ${String(pluginId)}`)
    return m
  }

  /** 同一成果物・同一pluginIdのロードをまとめる。固定入口を file: URL で動的 import する。 */
  function loadPlugin(p: Prepared, m: PluginManifest): Promise<AgentPlugin> {
    const key = `${p.dir}|${m.pluginId}`
    let l = loads.get(key)
    if (!l) {
      const made = (async (): Promise<AgentPlugin> => {
        let mod: unknown
        try { mod = await import(pathToFileURL(join(p.dir, m.entrypoint)).href) } catch (e) {
          throw new KurocoError('load', 'import_failed', errText(e), { cause: e })
        }
        const v = validateAgentPluginShape(isObj(mod) ? mod['default'] : undefined)
        if (!v.ok) throw new KurocoError('contract', 'invalid_export', issuesText(v.issues))
        log('debug', `loaded ${m.pluginId}@${m.version}`)
        return v.value
      })()
      loads.set(key, made)
      made.catch(() => { if (loads.get(key) === made) loads.delete(key) })
      l = made
    }
    return l
  }

  const kuroco: Kuroco = {
    async inspectSource(source: PluginSource, signal?: AbortSignal): Promise<AvailableVersion[]> {
      const list = await fetchList(sourceUrl(source), signal)
      return list.versions.map((e) => ({ version: e.version, target: { ...e.target }, sha256: e.sha256, archive: e.archive, pluginIds: [...e.pluginIds] }))
    },

    async preparePlugin(req: PrepareRequest): Promise<PreparedPlugin> {
      const a = checkPrepare(req)
      if (a.signal?.aborted) throw aborted()
      const key = JSON.stringify([a.url, a.version, targetKey(a.target), a.expectedDigest ?? null])
      let job = inflight.get(key)
      if (!job) {
        const ac = new AbortController()
        const j: Job = { ac, waiters: 0, promise: doPrepare(a, ac.signal) }
        j.promise.catch(() => {}).finally(() => { if (inflight.get(key) === j) inflight.delete(key) })
        inflight.set(key, j)
        job = j
      }
      const j = job
      j.waiters++
      const p = await new Promise<Prepared>((resolve, reject) => {
        const onAbort = (): void => {
          if (--j.waiters === 0) { j.ac.abort(); if (inflight.get(key) === j) inflight.delete(key) }
          reject(aborted())
        }
        a.signal?.addEventListener('abort', onAbort, { once: true })
        j.promise.then(resolve, reject).finally(() => a.signal?.removeEventListener('abort', onAbort))
      })
      const ref = Object.freeze({}) as unknown as PreparedRef
      refs.set(ref, p)
      return { info: structuredClone(p.info), ref }
    },

    listModels(ref: PreparedRef, pluginId: string): ModelInfo[] {
      return manifestOf(resolveRef(ref), pluginId).models.map((x) => ({ ...x }))
    },

    createAgent(ref: PreparedRef, options: CreateAgentOptions): Agent {
      const p = resolveRef(ref)
      if (!isObj(options)) throw badRequest('createAgent options must be an object')
      const m = manifestOf(p, options['pluginId'])
      const hd = options['hostDeps']
      if (!isObj(hd) || typeof hd['log'] !== 'function' || (hd['requestApproval'] !== undefined && typeof hd['requestApproval'] !== 'function')) {
        throw new KurocoError('unsupported', 'invalid_host_deps', 'hostDeps must provide log (and optionally requestApproval)')
      }
      const given = hd as unknown as HostDeps
      // 既知の依存だけを渡す（取得用の資格情報などホスト側の余分なキーを通さない）
      const deps: HostDeps = { log: (e) => given.log(e) }
      const approve = given.requestApproval
      if (approve) deps.requestApproval = (r, s) => approve.call(given, r, s)
      Object.freeze(deps)

      let instance: Promise<AgentInstance> | undefined
      const getInstance = (): Promise<AgentInstance> => {
        if (!instance) {
          const made = (async (): Promise<AgentInstance> => {
            const plugin = await loadPlugin(p, m)
            let inst: unknown
            try { inst = plugin.create(deps) } catch (e) { throw new KurocoError('start', 'create_failed', errText(e), { cause: e }) }
            const v = validateAgentInstanceShape(inst)
            if (!v.ok) throw new KurocoError('contract', 'invalid_instance', issuesText(v.issues))
            return v.value
          })()
          made.catch(() => { if (instance === made) instance = undefined })
          instance = made
        }
        return instance
      }

      async function start(req: StartRequest, signal?: AbortSignal): Promise<RunHandle> {
        if (!isObj(req) || typeof req['requestId'] !== 'string' || req['requestId'] === '') throw badRequest('requestId must be a non-empty string')
        const requestId = req.requestId
        const token = Symbol(requestId)
        const base = { requestId, log, onRelease: () => { activeRuns.delete(token) } }
        const cancelled = (): RunHandle => createRun({ ...base, allowSend: false, pre: { status: 'cancelled' } })
        try {
          if (signal?.aborted) return cancelled()
          // 他対象の成果物は準備・照会だけできる。このホストで動かない対象は、コードを読む前に未対応で返す
          if (!hostSupports(host, p.info.target)) {
            throw new KurocoError('unsupported', 'target_mismatch', `prepared target ${targetKey(p.info.target)} does not run on this host (${targetKey(host)})`)
          }
          const mode = m.capabilities.modes.find((x) => x.id === req.mode)
          if (!mode) throw new KurocoError('unsupported', 'unsupported_mode', `mode not supported: ${String(req.mode)}`)
          if (!m.models.some((x) => x.id === req.modelId)) throw new KurocoError('unsupported', 'unsupported_model', `model not supported: ${String(req.modelId)}`)
          if (req.resumeRef !== undefined) {
            if (typeof req.resumeRef !== 'string' || req.resumeRef === '') throw badRequest('resumeRef must be a non-empty string')
            if (!m.capabilities.resume) throw new KurocoError('unsupported', 'resume_unsupported', 'plugin does not support resume')
          }
          assertContractVersion(m)
          const s = resolveSettings(m.settings, req.settings)
          if (!s.ok) throw new KurocoError('unsupported', 'invalid_settings', issuesText(s.issues))
          const inst = await getInstance()
          if (signal?.aborted) return cancelled()
          let probe: unknown
          try { probe = await inst.probe({ settings: s.value }, signal) } catch (e) { throw new KurocoError('start', 'probe_failed', errText(e), { cause: e }) }
          if (!isObj(probe) || typeof probe['available'] !== 'boolean') throw new KurocoError('contract', 'invalid_probe', 'probe must return { available }')
          if (!probe['available']) throw new KurocoError('unsupported', 'unavailable', typeof probe['reason'] === 'string' ? probe['reason'] : 'plugin is not available')
          if (signal?.aborted) return cancelled()
          const preq: StartRequest = { requestId, mode: mode.id, modelId: req.modelId, input: req.input, settings: s.value }
          if (req.resumeRef !== undefined) preq.resumeRef = req.resumeRef
          let inner: unknown
          try { inner = await inst.start(preq, signal) } catch (e) { throw new KurocoError('start', 'start_failed', errText(e), { cause: e }) }
          const hv = validateRunHandleShape(inner)
          if (!hv.ok) {
            // 既に取得したハンドルの解放を試みる
            try { if (isObj(inner) && typeof inner['close'] === 'function') await (inner['close'] as () => Promise<void>).call(inner) } catch { /* 試みるだけ */ }
            throw new KurocoError('contract', 'invalid_handle', issuesText(hv.issues))
          }
          activeRuns.add(token)
          const o = { ...base, inner: hv.value, allowSend: mode.send }
          return createRun(signal ? { ...o, signal } : o)
        } catch (e) {
          const err = e instanceof KurocoError ? e : new KurocoError('start', 'start_failed', errText(e))
          return createRun({ ...base, allowSend: false, pre: { status: 'failed', failure: err.toFailure() } })
        }
      }
      return { start }
    },
  }
  return kuroco
}
