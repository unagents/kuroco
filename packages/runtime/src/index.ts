import { publishPack } from './publish.js'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  IssueCollector, KurocoError, SHA256_PATTERN, VERSION_PATTERN, assertContractVersion, checkTarget, pluginInfoFromManifest,
  resolveSettings, targetKey, validateAgentInstanceShape, validateAgentPluginShape, validateRunHandleShape, validateVersionList,
  type Agent, type AgentInstance, type AgentPlugin, type ApprovalDecision, type AvailableVersion, type CreateAgentOptions, type HostDeps, type Kuroco,
  type ModelInfo, type PluginManifest, type PluginSource, type PrepareRequest, type PreparedInfo, type PreparedPlugin,
  type PreparedRef, type RunHandle, type StartRequest, type Target, type VersionList,
} from '@kuroco/contract'
import { isObj, validateOptions, type KurocoOptions } from './config.js'
import { aborted, checkHttpsUrl, errText, fetchAllowed } from './fetch.js'
import { detectHostTarget, hostSupports } from './host.js'
import { issuesText, validatePack, type ValidatedPack } from './pack.js'
import { createRun } from './run.js'
import { createRunV2, type RunV2Core } from './run2.js'
import {
  isModeV2, negotiateStart,
  type AnswerResult, type HostRunHandle, type PluginRunHandleV2, type PluginStartRequestV2, type StartRequestV2,
} from '@kuroco/contract'
import { gunzipLimited, parseTar, type PackFile } from './tar.js'

export type { KurocoOptions, ResolveSourceAccess, SourceAccess, StoreConfig, StoreLimits } from './config.js'
export { detectHostTarget } from './host.js'

interface Prepared {
  dir: string
  info: PreparedInfo
  manifests: Map<string, PluginManifest>
}

interface Job { ac: AbortController; waiters: number; wants: Array<string | undefined>; promise: Promise<Prepared> }

/** 実行中（開始中を含む）の依頼。保留中の承認要求は、この依頼の中断・close・終端で取り消す。 */
interface ActiveRun { token: symbol; approvals: AbortController; v2?: RunV2Core }

/** v1 の実行ハンドル（開始前に終端が決まった物を含む）へ、契約版と `answerQuestion`（常に `question_unsupported`）を足す。 */
function asHost(h: RunHandle, contractVersion: 1 | 2): HostRunHandle {
  const answerQuestion = async (): Promise<AnswerResult> => ({ accepted: false, code: 'question_unsupported', message: 'this run does not handle questions' })
  return Object.assign(h, { contractVersion, answerQuestion }) as unknown as HostRunHandle
}

/** これより古い tmp/stage-*・tmp/trash-* を crash の残骸として消す（他プロセスが作業中の物は消さない）。 */
const STALE_STAGE_MS = 10 * 60 * 1000

interface PrepareArgs { url: string; version: string; target: Target; expectedDigest?: string; signal?: AbortSignal }

const badRequest = (m: string): KurocoError => new KurocoError('unsupported', 'invalid_request', m)
const digestMismatch = (): KurocoError => new KurocoError('integrity', 'digest_mismatch', 'expectedDigest differs from the digest in the version list')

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

  /** crash で残った展開途中（stage-*）・退避済み（trash-*）の dir を消す。古い物だけを対象にする。 */
  function sweepStale(): void {
    const tmpRoot = join(opt.store.dir, 'tmp')
    let names: string[]
    try { names = readdirSync(tmpRoot) } catch { return }
    const now = Date.now()
    for (const n of names) {
      if (!n.startsWith('stage-') && !n.startsWith('trash-')) continue
      const p = join(tmpRoot, n)
      try { if (now - statSync(p).mtimeMs >= STALE_STAGE_MS) rmSync(p, { recursive: true, force: true }) } catch { /* 掃除は試みるだけ */ }
    }
  }

  async function doPrepare(a: PrepareArgs, signal: AbortSignal, wants: ReadonlyArray<string | undefined>, dead: () => void): Promise<Prepared> {
    sweepStale()
    const list = await fetchList(a.url, signal)
    const tkey = targetKey(a.target)
    const entry = list.versions.find((e) => e.version === a.version && targetKey(e.target) === tkey)
    if (!entry) throw new KurocoError('unsupported', 'version_not_found', `no entry for ${a.version} @ ${tkey}`)
    const sha256 = entry.sha256
    // expectedDigest の照合は呼び出しごとに行う。合流中のどの呼び出しとも合わない時だけ、アーカイブを取得せずにここで止める
    if (wants.length > 0 && wants.every((d) => d !== undefined && d !== sha256)) { dead(); throw digestMismatch() }
    const dir = join(opt.store.dir, 'packs', a.version, tkey.replaceAll('/', '+'), sha256)
    const want = { version: a.version, target: a.target, pluginIds: entry.pluginIds }
    let pack: ValidatedPack | undefined
    let corrupt = false
    const readStored = (): ValidatedPack => validatePack((rel) => { try { return readFileSync(join(dir, rel)) } catch { return undefined } }, want)
    if (existsSync(dir)) {
      try {
        pack = readStored()
      } catch (e) {
        // 破損した保存物は使わない。取り直して検証に通った時だけ、退けて置き換える
        corrupt = true
        log('warn', `stored pack failed validation (store_corrupt), fetching again: ${errText(e)}`)
      }
    }
    if (!pack) {
      const archiveUrl = new URL(entry.archive, a.url).href
      const buf = await fetchAllowed(archiveUrl, opt.resolveSourceAccess, limits.maxArchiveBytes,
        () => new KurocoError('fetch', 'archive_too_large', 'archive exceeds size limit'), signal)
      const got = createHash('sha256').update(buf).digest('hex')
      if (got !== sha256) throw new KurocoError('integrity', 'sha256_mismatch', 'archive SHA-256 mismatch')
      const tar = await gunzipLimited(buf, limits.maxExtractedBytes + limits.maxEntries * 1024 + 20480)
      const files = parseTar(tar, limits)
      const map = new Map(files.map((f) => [f.path, f.data]))
      pack = validatePack((rel) => map.get(rel), want)
      if (signal.aborted) throw aborted()
      publishPack(opt.store.dir, files, dir, corrupt, () => { try { readStored(); return true } catch { return false } })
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
      const key = JSON.stringify([a.url, a.version, targetKey(a.target)])
      let job = inflight.get(key)
      if (!job) {
        const ac = new AbortController()
        const wants: Array<string | undefined> = []
        const j: Job = { ac, waiters: 0, wants, promise: doPrepare(a, ac.signal, wants, () => { if (inflight.get(key) === j) inflight.delete(key) }) }
        j.promise.catch(() => {}).finally(() => { if (inflight.get(key) === j) inflight.delete(key) })
        inflight.set(key, j)
        job = j
      }
      const j = job
      j.wants.push(a.expectedDigest)
      j.waiters++
      const p = await new Promise<Prepared>((resolve, reject) => {
        const onAbort = (): void => {
          // 中断した呼び出しの digest は照合の対象から外す（残すと、残りの全員が不一致でもアーカイブを取得してしまう）
          const i = j.wants.indexOf(a.expectedDigest)
          if (i !== -1) j.wants.splice(i, 1)
          if (--j.waiters === 0) { j.ac.abort(); if (inflight.get(key) === j) inflight.delete(key) }
          reject(aborted())
        }
        a.signal?.addEventListener('abort', onAbort, { once: true })
        j.promise.then(resolve, reject).finally(() => a.signal?.removeEventListener('abort', onAbort))
      })
      if (a.expectedDigest !== undefined && a.expectedDigest !== p.info.sha256) throw digestMismatch()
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
      /** この agent で実行中（開始中を含む）の依頼。requestId で分ける。 */
      const active = new Map<string, ActiveRun>()
      const approve = given.requestApproval
      if (m.contractVersion === 2) {
        // 契約 v2: 窓口は常に渡し、依頼ごとの制御（run2.ts）が要求の状態と可否を持つ。呼べない条件で呼んだ時は契約違反になる
        deps.requestApproval = async (r, s) => {
          const run = isObj(r) && typeof r['requestId'] === 'string' ? active.get(r['requestId']) : undefined
          if (!run?.v2) throw new KurocoError('contract', 'approval_request_id', 'approval requestId does not belong to a running request of this agent')
          return run.v2.requestApproval(r, s)
        }
      } else if (approve) {
        // 承認要求は、この agent で実行中の依頼の requestId だけを通す。依頼の中断・close・終端で取り消す
        deps.requestApproval = async (r, s) => {
          const run = isObj(r) && typeof r['requestId'] === 'string' ? active.get(r['requestId']) : undefined
          if (!run) throw new KurocoError('contract', 'approval_request_id', 'approval requestId does not belong to a running request of this agent')
          if (run.approvals.signal.aborted || s?.aborted) throw aborted()
          const ac = new AbortController()
          const stop = (): void => { ac.abort() }
          run.approvals.signal.addEventListener('abort', stop, { once: true })
          s?.addEventListener('abort', stop, { once: true })
          try {
            return await new Promise<ApprovalDecision>((resolve, reject) => {
              ac.signal.addEventListener('abort', () => { reject(aborted()) }, { once: true })
              Promise.resolve().then(() => approve.call(given, r, ac.signal)).then(resolve, reject)
            })
          } finally {
            run.approvals.signal.removeEventListener('abort', stop)
            s?.removeEventListener('abort', stop)
          }
        }
      }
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

      async function start(req: StartRequestV2, signal?: AbortSignal): Promise<HostRunHandle> {
        if (!isObj(req) || typeof req['requestId'] !== 'string' || req['requestId'] === '') throw badRequest('requestId must be a non-empty string')
        const requestId = req.requestId
        // 開始前に終端が決まった時のハンドルの契約版。ホストが読める版から選ぶ（終端イベントの形は v1・v2 で同じ）
        const hvs: unknown[] = Array.isArray(req.hostContractVersions) ? req.hostContractVersions : [1]
        const failVer: 1 | 2 = m.contractVersion === 2 && hvs.includes(2) ? 2 : hvs.includes(1) || !hvs.includes(2) ? 1 : 2
        if (active.has(requestId)) {
          // 実行中の依頼には触れず、ほかの開始失敗と同じ形（failed 終端の run）で返す
          const dup = new KurocoError('unsupported', 'duplicate_request_id', `requestId is already running on this agent: ${requestId}`)
          return asHost(createRun({ requestId, log, onRelease: () => {}, allowSend: false, pre: { status: 'failed', failure: dup.toFailure() } }), failVer)
        }
        const token = Symbol(requestId)
        const run: ActiveRun = { token, approvals: new AbortController() }
        active.set(requestId, run)
        const cancelApprovals = (): void => { run.approvals.abort() }
        signal?.addEventListener('abort', cancelApprovals, { once: true })
        const release = (): void => {
          signal?.removeEventListener('abort', cancelApprovals)
          cancelApprovals()
          run.v2?.abandon()
          if (active.get(requestId) === run) active.delete(requestId)
          activeRuns.delete(token)
        }
        const base = { requestId, log, onRelease: release, onInterrupt: cancelApprovals }
        const cancelled = (): HostRunHandle => { release(); return asHost(createRun({ ...base, allowSend: false, pre: { status: 'cancelled' } }), failVer) }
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
          // 起動前の照合（仕様 §6.7）。プラグインのコードを読む前に、契約版・対話・必須の出力を確かめる
          const neg = negotiateStart({ contractVersion: m.contractVersion, mode, request: req, hasApprovalWindow: approve !== undefined })
          if (!neg.ok) throw new KurocoError('unsupported', neg.code === 'invalid_start_request' ? 'invalid_request' : neg.code, neg.message)
          const s = resolveSettings(m.settings, req.settings)
          if (!s.ok) throw new KurocoError('unsupported', 'invalid_settings', issuesText(s.issues))
          const inst = await getInstance()
          if (signal?.aborted) return cancelled()
          let probe: unknown
          try { probe = await inst.probe({ settings: s.value }, signal) } catch (e) { throw new KurocoError('start', 'probe_failed', errText(e), { cause: e }) }
          if (!isObj(probe) || typeof probe['available'] !== 'boolean') throw new KurocoError('contract', 'invalid_probe', 'probe must return { available }')
          if (!probe['available']) throw new KurocoError('unsupported', 'unavailable', typeof probe['reason'] === 'string' ? probe['reason'] : 'plugin is not available')
          if (signal?.aborted) return cancelled()
          if (isModeV2(mode)) {
            const core = createRunV2(approve
              ? { requestId, mode, interaction: neg.interaction, log, onRelease: release, approve: (r, sig) => approve.call(given, r, sig) }
              : { requestId, mode, interaction: neg.interaction, log, onRelease: release })
            run.v2 = core
            const preq2: PluginStartRequestV2 = { requestId, mode: mode.id, modelId: req.modelId, input: req.input, settings: s.value, interaction: { ...neg.interaction } }
            if (req.resumeRef !== undefined) preq2.resumeRef = req.resumeRef
            let inner2: unknown
            try { inner2 = await inst.start(preq2, signal) } catch (e) { throw new KurocoError('start', 'start_failed', errText(e), { cause: e }) }
            const hv2 = validateRunHandleShape(inner2)
            const aq = isObj(inner2) ? inner2['answerQuestion'] : undefined
            if (!hv2.ok || (aq !== undefined && typeof aq !== 'function')) {
              try { if (isObj(inner2) && typeof inner2['close'] === 'function') await (inner2['close'] as () => Promise<void>).call(inner2) } catch { /* 試みるだけ */ }
              throw new KurocoError('contract', 'invalid_handle', hv2.ok ? 'answerQuestion must be a function when present' : issuesText(hv2.issues))
            }
            activeRuns.add(token)
            return core.attach(hv2.value as unknown as PluginRunHandleV2, signal)
          }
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
          return asHost(createRun(signal ? { ...o, signal } : o), 1)
        } catch (e) {
          // 開始中（import・probe・start）に中断された時は、起動失敗でなく cancelled で終える
          if (signal?.aborted) return cancelled()
          release()
          const err = e instanceof KurocoError ? e : new KurocoError('start', 'start_failed', errText(e))
          return asHost(createRun({ ...base, allowSend: false, pre: { status: 'failed', failure: err.toFailure() } }), failVer)
        }
      }
      return { start: start as Agent['start'] }
    },
  }
  return kuroco
}

export { githubLatestReleaseUrl, kuroco } from './sdk.js'
export type { AgentExports, AgentInfo, KurocoSDK, LoadAgentOptions, ModelKey, PlacementOptions, SdkConfig, SdkLimits } from './sdk.js'
export type { ModelInfo as AgentModelInfo } from './sdk.js'
