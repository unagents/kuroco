import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import {
  KurocoError, checkEventSequence,
  type HostDeps, type LogEntry, type OutputEvent, type PrepareRequest, type RunEvent, type RunHandle, type SettingValue,
  type StartRequest, type Target, type TerminalEvent,
} from '@kuroco/contract/dist/src/internal.js'
import { createKuroco, detectHostTarget, type StoreLimits } from '../src/legacy.js'
import { assert, runAll, test } from './harness.js'
import { publishPack } from '../src/publish.js'
import { makeTar, packEntries, startServer, type TarEntry } from './util.js'

const runtimeName = (globalThis as { Bun?: { version: string } }).Bun ? `bun ${(globalThis as unknown as { Bun: { version: string } }).Bun.version}` : `node ${process.versions.node}`
console.log(`runtime: ${runtimeName}`)

const server = await startServer()
/** 実行中のホストで動く対象（libc・runtime は不問）。 */
const T = { os: process.platform, cpu: process.arch } as Target
const TDIR = `${process.platform}+${process.arch}+-+-`
/** ホストと OS・CPU が違う対象。 */
const OTHER: Target = process.platform === 'linux' && process.arch === 'x64' ? { os: 'darwin', cpu: 'arm64' } : { os: 'linux', cpu: 'x64' }
const LIMITS: StoreLimits = { maxVersionListBytes: 65536, maxArchiveBytes: 1 << 20, maxExtractedBytes: 1 << 20, maxEntries: 100 }
const PACKS: Array<[string, string[]]> = [['1.0.0', ['synthetic-alpha']], ['2.0.0', ['synthetic-alpha', 'synthetic-beta']]]
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')
const loads = (): string[] => ((globalThis as { __kurocoLoads?: string[] }).__kurocoLoads ??= [])
const resetLoads = (): void => { loads().length = 0 }
const deps: HostDeps = { log: () => {} }

interface SetupOpt {
  auth?: boolean
  limits?: Partial<StoreLimits>
  archive?: (version: string, entries: TarEntry[]) => TarEntry[] | Buffer
  listSha?: (real: string) => string
  target?: Target
}
/** 試験が作った一時 dir。プロセスの終了時に必ず消す（試験の失敗・例外での終了でも）。 */
const temps: string[] = []
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}
process.on('exit', () => {
  for (const d of temps) {
    try { rmSync(d, { recursive: true, force: true }) } catch { /* 消せない物は残す */ }
  }
})

let siteNo = 0
function setup(o: SetupOpt = {}) {
  const prefix = `/${o.auth ? 'auth' : 'pub'}/s${siteNo++}`
  const dir = tmp('kuroco-store-')
  const shas: Record<string, string> = {}
  const tgzs: Record<string, Buffer> = {}
  const target = o.target ?? T
  const versions = PACKS.map(([version, pluginIds]) => {
    const made = o.archive ? o.archive(version, packEntries(version, target)) : packEntries(version, target)
    const tgz = Buffer.isBuffer(made) ? made : gzipSync(makeTar(made))
    server.routes.set(`${prefix}/${version}.tar.gz`, { body: tgz })
    shas[version] = sha(tgz)
    tgzs[version] = tgz
    return { version, target, archive: `${version}.tar.gz`, sha256: o.listSha ? o.listSha(sha(tgz)) : sha(tgz), pluginIds }
  })
  server.routes.set(`${prefix}/versions.json`, { body: JSON.stringify({ schemaVersion: 1, versions }) })
  const source = { versionListUrl: `${server.origin}${prefix}/versions.json` }
  const logs: LogEntry[] = []
  const access = (url: string) => {
    if (!url.startsWith(`${server.origin}/`)) return { allowed: false as const }
    return url.includes('/auth/')
      ? { allowed: true as const, ca: server.ca, headers: { authorization: 'Bearer test-token' } }
      : { allowed: true as const, ca: server.ca }
  }
  const make = (d: string = dir) => createKuroco({
    store: { dir: d, limits: { ...LIMITS, ...o.limits } }, resolveSourceAccess: access, log: (e) => { logs.push(e) },
  })
  return { prefix, dir, source, target, kuroco: make(), make, logs, shas, tgzs, archivePath: (v: string) => `${prefix}/${v}.tar.gz` }
}
type Env = ReturnType<typeof setup>

const prep = (e: Env, version: string, extra: Partial<PrepareRequest> = {}) =>
  e.kuroco.preparePlugin({ source: e.source, version, target: e.target, ...extra })

function published(dir: string): string[] {
  const root = join(dir, 'packs')
  if (!existsSync(root)) return []
  const out: string[] = []
  for (const v of readdirSync(root)) for (const t of readdirSync(join(root, v))) for (const s of readdirSync(join(root, v, t))) out.push(`${v}/${t}/${s}`)
  return out.sort()
}
const staged = (dir: string): string[] => (existsSync(join(dir, 'tmp')) ? readdirSync(join(dir, 'tmp')) : [])

async function rejectsWith(p: Promise<unknown>, category: string, code?: string): Promise<void> {
  let err: unknown
  try { await p } catch (e) { err = e }
  if (!(err instanceof KurocoError)) throw new Error(`expected KurocoError ${category}/${code ?? '*'}, got ${String(err)}`)
  assert.equal(err.category, category, err.message)
  if (code !== undefined) assert.equal(err.code, code, err.message)
}
function throwsWith(fn: () => unknown, category: string, code?: string): void {
  let err: unknown
  try { fn() } catch (e) { err = e }
  if (!(err instanceof KurocoError)) throw new Error(`expected KurocoError ${category}/${code ?? '*'}, got ${String(err)}`)
  assert.equal(err.category, category, err.message)
  if (code !== undefined) assert.equal(err.code, code, err.message)
}

interface RunOpt { mode?: string; modelId?: string; settings?: Record<string, SettingValue>; resumeRef?: string; requestId?: string }
function req(input: unknown, o: RunOpt = {}): StartRequest {
  const r: StartRequest = { requestId: o.requestId ?? 'r', mode: o.mode ?? 'chat', modelId: o.modelId ?? 'syn-small', input }
  if (o.settings) r.settings = o.settings
  if (o.resumeRef !== undefined) r.resumeRef = o.resumeRef
  return r
}
async function agentFor(e: Env, version = '2.0.0', pluginId = 'synthetic-alpha', hostDeps: HostDeps = deps) {
  const p = await prep(e, version)
  return e.kuroco.createAgent(p.ref, { pluginId, hostDeps })
}
async function collect(h: RunHandle): Promise<RunEvent[]> {
  const out: RunEvent[] = []
  for await (const ev of h.events) out.push(ev)
  return out
}
const texts = (ev: RunEvent[]): string[] => ev.filter((x) => x.type === 'output').map((x) => (x as OutputEvent).text)
function last(ev: RunEvent[]): TerminalEvent {
  const t = ev.at(-1)
  if (!t || t.type !== 'terminal') throw new Error(`last event is not terminal: ${JSON.stringify(t)}`)
  assert.equal(ev.filter((x) => x.type === 'terminal').length, 1, 'exactly one terminal')
  return t
}
function expectFailed(ev: RunEvent[], category: string, code: string): void {
  const t = last(ev)
  assert.equal(t.status, 'failed')
  assert.equal(`${t.failure?.category}/${t.failure?.code}`, `${category}/${code}`, t.failure?.message)
  assert.deepEqual(checkEventSequence(ev, ev[0]?.requestId), [])
}

// ---- createKuroco ----
test('createKuroco validates config; no network, no store writes, no code', () => {
  const ok = { store: { dir: tmpdir(), limits: LIMITS }, resolveSourceAccess: () => ({ allowed: false as const }), log: () => {} }
  throwsWith(() => createKuroco({} as never), 'unsupported', 'invalid_config')
  throwsWith(() => createKuroco({ ...ok, store: { dir: 'relative', limits: LIMITS } }), 'unsupported', 'invalid_config')
  throwsWith(() => createKuroco({ ...ok, store: { dir: tmpdir() } } as never), 'unsupported', 'invalid_config')
  throwsWith(() => createKuroco({ ...ok, store: { dir: tmpdir(), limits: { ...LIMITS, maxEntries: Infinity } } }), 'unsupported', 'invalid_config')
  throwsWith(() => createKuroco({ ...ok, extra: 1 } as never), 'unsupported', 'invalid_config')
  resetLoads()
  const before = server.hits.length
  const e = setup()
  assert.equal(server.hits.length, before)
  assert.deepEqual(readdirSync(e.dir), [])
  assert.deepEqual(loads(), [])
})

// ---- 取得・準備（#2） ----
test('inspectSource returns version metadata only; fetches no archive, runs no code', async () => {
  resetLoads()
  const e = setup()
  const av = await e.kuroco.inspectSource(e.source)
  assert.deepEqual(av.map((x) => x.version), ['1.0.0', '2.0.0'])
  assert.deepEqual(av[1], { version: '2.0.0', target: T, sha256: e.shas['2.0.0'], archive: '2.0.0.tar.gz', pluginIds: ['synthetic-alpha', 'synthetic-beta'] })
  assert.equal(server.count(e.archivePath('1.0.0')) + server.count(e.archivePath('2.0.0')), 0)
  assert.deepEqual(readdirSync(e.dir), [])
  assert.deepEqual(loads(), [])
})

test('prepare + listModels + createAgent: catalog info from manifest, separate store per version, no code executed', async () => {
  resetLoads()
  const e = setup()
  const p1 = await prep(e, '1.0.0')
  const p2 = await prep(e, '2.0.0')
  assert.deepEqual(JSON.parse(JSON.stringify(p2.info)), p2.info)
  assert.equal(p2.info.version, '2.0.0')
  assert.equal(p2.info.sha256, e.shas['2.0.0'])
  assert.deepEqual(p2.info.source, e.source)
  assert.deepEqual(p2.info.plugins.map((x) => x.pluginId), ['synthetic-alpha', 'synthetic-beta'])
  assert.deepEqual(p1.info.plugins.map((x) => `${x.pluginId}@${x.version}`), ['synthetic-alpha@1.0.0'])
  assert.deepEqual(e.kuroco.listModels(p2.ref, 'synthetic-alpha'), [
    { id: 'syn-small', displayName: 'Synthetic Small', default: true }, { id: 'syn-large', displayName: 'Synthetic Large' },
  ])
  assert.deepEqual(e.kuroco.listModels(p1.ref, 'synthetic-alpha').map((x) => x.id), ['syn-small'])
  e.kuroco.createAgent(p1.ref, { pluginId: 'synthetic-alpha', hostDeps: deps })
  e.kuroco.createAgent(p2.ref, { pluginId: 'synthetic-beta', hostDeps: deps })
  assert.deepEqual(loads(), [])
  assert.deepEqual(published(e.dir), [`1.0.0/${TDIR}/${e.shas['1.0.0']}`, `2.0.0/${TDIR}/${e.shas['2.0.0']}`])
  assert.deepEqual(staged(e.dir), [])
  throwsWith(() => e.kuroco.listModels(p2.ref, 'nope'), 'unsupported', 'unknown_plugin')
  throwsWith(() => e.kuroco.listModels(p1.ref, 'synthetic-beta'), 'unsupported', 'unknown_plugin')
  throwsWith(() => e.kuroco.listModels({} as never, 'synthetic-alpha'), 'contract', 'invalid_ref')
  throwsWith(() => e.make().listModels(p2.ref, 'synthetic-alpha'), 'contract', 'invalid_ref')
  throwsWith(() => e.kuroco.createAgent(p2.ref, { pluginId: 'synthetic-alpha', hostDeps: {} as never }), 'unsupported', 'invalid_host_deps')
})

test('prepare: unknown version / target, malformed request', async () => {
  const e = setup()
  await rejectsWith(prep(e, '9.9.9'), 'unsupported', 'version_not_found')
  await rejectsWith(e.kuroco.preparePlugin({ source: e.source, version: '2.0.0', target: OTHER }), 'unsupported', 'version_not_found')
  await rejectsWith(prep(e, '^2.0.0'), 'unsupported', 'invalid_request')
  await rejectsWith(prep(e, 'latest'), 'unsupported', 'invalid_request')
  await rejectsWith(prep(e, '2.0.0', { expectedDigest: 'abc' }), 'unsupported', 'invalid_request')
  assert.deepEqual(published(e.dir), [])
})

test('digest: list digest and expectedDigest are both enforced', async () => {
  const wrong = 'f'.repeat(64)
  const a = setup({ listSha: () => wrong })
  await rejectsWith(prep(a, '2.0.0'), 'integrity', 'sha256_mismatch')
  assert.deepEqual(published(a.dir), [])
  assert.deepEqual(staged(a.dir), [])
  const b = setup()
  await rejectsWith(prep(b, '2.0.0', { expectedDigest: wrong }), 'integrity', 'digest_mismatch')
  assert.equal(server.count(b.archivePath('2.0.0')), 0)
  const ok = await prep(b, '2.0.0', { expectedDigest: b.shas['2.0.0'] as string })
  assert.equal(ok.info.sha256, b.shas['2.0.0'])
})

const badArchives: Array<[string, NonNullable<SetupOpt['archive']>, string, string]> = [
  ['symlink entry', (_v, en) => [...en, { path: 'plugins/link', type: '2', linkname: '/etc/passwd' }], 'integrity', 'tar_entry_type'],
  ['hard link entry', (_v, en) => [...en, { path: 'plugins/hard', type: '1', linkname: 'index.json' }], 'integrity', 'tar_entry_type'],
  ['path traversal', (_v, en) => [...en, { path: '../evil.mjs', data: 'x' }], 'integrity', 'tar_path'],
  ['absolute path', (_v, en) => [...en, { path: '/abs.mjs', data: 'x' }], 'integrity', 'tar_path'],
  ['duplicate entry', (_v, en) => [...en, en[0] as TarEntry], 'integrity', 'tar_duplicate'],
  ['file/dir collision', (_v, en) => [...en, { path: 'index.json/x.mjs', data: 'x' }], 'integrity', 'tar_duplicate'],
  ['bad header checksum', (_v, en) => gzipSync(makeTar(en, { badChecksum: true })), 'integrity', 'tar_checksum'],
  ['not gzip', () => Buffer.from('this is not a gzip stream'), 'integrity', 'invalid_gzip'],
  ['truncated tar', (_v, en) => gzipSync(makeTar(en).subarray(0, 512 * 3)), 'integrity', 'tar_truncated'],
  ['invalid manifest', (_v, en) => en.map((x) => (x.path.endsWith('alpha/manifest.json') ? { path: x.path, data: '{"schemaVersion":1}' } : x)), 'contract', 'invalid_manifest'],
  ['manifest not JSON', (_v, en) => en.map((x) => (x.path.endsWith('alpha/manifest.json') ? { path: x.path, data: '{' } : x)), 'contract', 'invalid_manifest'],
  ['missing entrypoint', (_v, en) => en.filter((x) => !x.path.endsWith('alpha/index.mjs')), 'contract', 'entrypoint_missing'],
  ['missing index', (_v, en) => en.filter((x) => x.path !== 'index.json'), 'contract', 'index_missing'],
  ['pack differs from version list', (v, en) => (v === '2.0.0' ? packEntries('1.0.0', T) : en), 'contract', 'plugin_ids_mismatch'],
]
for (const [name, archive, category, code] of badArchives) {
  test(`reject archive: ${name} (nothing published, no code)`, async () => {
    resetLoads()
    const e = setup({ archive })
    await rejectsWith(prep(e, '2.0.0'), category, code)
    assert.deepEqual(published(e.dir), [])
    assert.deepEqual(staged(e.dir), [])
    assert.deepEqual(loads(), [])
  })
}

const limitCases: Array<[string, Partial<StoreLimits>, string, string]> = [
  ['entry count', { maxEntries: 2 }, 'integrity', 'too_many_entries'],
  ['extracted size', { maxExtractedBytes: 100 }, 'integrity', 'extracted_too_large'],
  ['archive size', { maxArchiveBytes: 50 }, 'fetch', 'archive_too_large'],
  ['version list size', { maxVersionListBytes: 10 }, 'fetch', 'version_list_too_large'],
]
for (const [name, limits, category, code] of limitCases) {
  test(`limit exceeded: ${name} is not applied`, async () => {
    const e = setup({ limits })
    await rejectsWith(prep(e, '2.0.0'), category, code)
    assert.deepEqual(published(e.dir), [])
    assert.deepEqual(staged(e.dir), [])
  })
}

test('concurrent prepare of the same key fetches once; a second instance reuses the store', async () => {
  const e = setup()
  const all = await Promise.all(Array.from({ length: 6 }, () => prep(e, '2.0.0')))
  assert.equal(server.count(e.archivePath('2.0.0')), 1)
  for (const p of all) assert.deepEqual(p.info, all[0]?.info)
  assert.equal(new Set(all.map((p) => p.ref)).size, 6)
  assert.deepEqual(published(e.dir), [`2.0.0/${TDIR}/${e.shas['2.0.0']}`])
  const k2 = e.make()
  const again = await k2.preparePlugin({ source: e.source, version: '2.0.0', target: T })
  assert.equal(server.count(e.archivePath('2.0.0')), 1)
  assert.deepEqual(again.info, all[0]?.info)
})

test('source access: https only, allow-list per URL, auth not passed across redirects', async () => {
  const e = setup({ auth: true })
  await rejectsWith(e.kuroco.inspectSource({ versionListUrl: `http://127.0.0.1:${server.port}/pub/v.json` }), 'fetch', 'not_https')
  const before = server.hits.length
  await rejectsWith(e.kuroco.inspectSource({ versionListUrl: `https://localhost:${server.port}${e.prefix}/versions.json` }), 'fetch', 'source_not_allowed')
  assert.equal(server.hits.length, before)

  // 認証付きの取得元 → 認証なしの許可済みURLへリダイレクト。認証ヘッダーは移らない。
  const moved = `/pub/moved-${siteNo++}.tar.gz`
  server.routes.set(moved, { body: e.tgzs['2.0.0'] as Buffer })
  server.routes.set(e.archivePath('2.0.0'), { status: 302, headers: { location: moved } })
  const p = await prep(e, '2.0.0')
  assert.equal(p.info.sha256, e.shas['2.0.0'])
  const auth = (path: string) => server.hits.filter((h) => h.path === path).map((h) => h.authorization)
  assert.deepEqual(auth(`${e.prefix}/versions.json`), ['Bearer test-token'])
  assert.deepEqual(auth(e.archivePath('2.0.0')), ['Bearer test-token'])
  assert.deepEqual(auth(moved), [undefined])

  // 許可外へのリダイレクトは追わない（接続もしない）。
  const outside = `/pub/outside-${siteNo++}.tar.gz`
  server.routes.set(outside, { body: e.tgzs['1.0.0'] as Buffer })
  server.routes.set(e.archivePath('1.0.0'), { status: 302, headers: { location: `https://localhost:${server.port}${outside}` } })
  await rejectsWith(prep(e, '1.0.0'), 'fetch', 'source_not_allowed')
  assert.equal(server.count(outside), 0)
  server.routes.set(e.archivePath('1.0.0'), { status: 302, headers: { location: `http://127.0.0.1:${server.port}${outside}` } })
  await rejectsWith(prep(e, '1.0.0'), 'fetch', 'not_https')
  assert.equal(server.count(outside), 0)
  server.routes.delete(e.archivePath('1.0.0'))
  await rejectsWith(prep(e, '1.0.0'), 'fetch', 'http_status')
})

test('prepare with an aborted signal is reported as aborted', async () => {
  const e = setup()
  const ac = new AbortController()
  ac.abort()
  await rejectsWith(prep(e, '2.0.0', { signal: ac.signal }), 'aborted', 'aborted')
  assert.equal(server.count(`${e.prefix}/versions.json`), 0)
})

// ---- 遅延ロード・DI・ライフサイクル（#3） ----
test('load happens at first start only, for the requested version and pluginId, once per artifact', async () => {
  resetLoads()
  const e = setup()
  const p1 = await prep(e, '1.0.0')
  const p2 = await prep(e, '2.0.0')
  const a2 = e.kuroco.createAgent(p2.ref, { pluginId: 'synthetic-alpha', hostDeps: deps })
  const a1 = e.kuroco.createAgent(p1.ref, { pluginId: 'synthetic-alpha', hostDeps: deps })
  assert.deepEqual(loads(), [])
  const ev2 = await collect(await a2.start(req({ scenario: 'ok' })))
  assert.deepEqual(loads(), ['synthetic-alpha@2.0.0'])
  assert.ok(texts(ev2)[0]?.includes('synthetic-alpha@2.0.0 model=syn-small'), texts(ev2)[0])
  assert.equal(last(ev2).status, 'completed')
  assert.deepEqual(checkEventSequence(ev2, 'r'), [])
  // 同じ成果物・同じ pluginId は、別の agent・並行 start でもロード1回
  const more = [a2, e.kuroco.createAgent(p2.ref, { pluginId: 'synthetic-alpha', hostDeps: deps }), e.kuroco.createAgent((await prep(e, '2.0.0')).ref, { pluginId: 'synthetic-alpha', hostDeps: deps })]
  await Promise.all(more.map(async (a) => collect(await a.start(req({ scenario: 'ok' })))))
  assert.deepEqual(loads(), ['synthetic-alpha@2.0.0'])
  // 別の版は別にロードされ、上書きしない
  const ev1 = await collect(await a1.start(req({ scenario: 'ok' })))
  assert.ok(texts(ev1)[0]?.includes('synthetic-alpha@1.0.0'), texts(ev1)[0])
  assert.deepEqual(loads(), ['synthetic-alpha@2.0.0', 'synthetic-alpha@1.0.0'])
  const ev2b = await collect(await a2.start(req({ scenario: 'ok' })))
  assert.ok(texts(ev2b)[0]?.includes('synthetic-alpha@2.0.0'), texts(ev2b)[0])
})

test('concurrent first starts load the module once', async () => {
  resetLoads()
  const e = setup()
  const p = await prep(e, '2.0.0')
  const agents = Array.from({ length: 5 }, () => e.kuroco.createAgent(p.ref, { pluginId: 'synthetic-beta', hostDeps: deps }))
  const evs = await Promise.all(agents.map(async (a, i) => collect(await a.start(req({ scenario: 'echo', text: `t${i}` }, { requestId: `q${i}` })))))
  assert.deepEqual(loads(), ['synthetic-beta@2.0.0'])
  evs.forEach((ev, i) => { assert.deepEqual(texts(ev), [`t${i}`]); assert.deepEqual(checkEventSequence(ev, `q${i}`), []) })
})

test('start rejects unsupported model / mode / settings / resume before loading any code', async () => {
  resetLoads()
  const e = setup()
  const a = await agentFor(e)
  expectFailed(await collect(await a.start(req({ scenario: 'ok' }, { modelId: 'nope' }))), 'unsupported', 'unsupported_model')
  expectFailed(await collect(await a.start(req({ scenario: 'ok' }, { mode: 'nope' }))), 'unsupported', 'unsupported_mode')
  expectFailed(await collect(await a.start(req({ scenario: 'ok' }, { settings: { nope: 1 } }))), 'unsupported', 'invalid_settings')
  expectFailed(await collect(await a.start(req({ scenario: 'ok' }, { settings: { greeting: 1 } }))), 'unsupported', 'invalid_settings')
  const p1 = await prep(e, '1.0.0')
  if (p1.info.plugins[0]?.capabilities.resume === false) {
    const a1 = e.kuroco.createAgent(p1.ref, { pluginId: 'synthetic-alpha', hostDeps: deps })
    expectFailed(await collect(await a1.start(req({ scenario: 'ok' }, { resumeRef: 'sess-1' }))), 'unsupported', 'resume_unsupported')
  }
  await rejectsWith(a.start(req({ scenario: 'ok' }, { requestId: '' })), 'unsupported', 'invalid_request')
  assert.deepEqual(loads(), [])
  // 1件だけ、seq 0 の終端
  const ev = await collect(await a.start(req({ scenario: 'ok' }, { modelId: 'nope' })))
  assert.deepEqual(ev.map((x) => [x.type, x.seq]), [['terminal', 0]])
})

test('foreign target: prepare / listModels / createAgent work, start is unsupported without loading code', async () => {
  resetLoads()
  const host = detectHostTarget()
  const otherRuntime: Target = { os: host.os, cpu: host.cpu, runtime: host.runtime === 'bun' ? 'node' : 'bun' }
  for (const target of [OTHER, otherRuntime]) {
    const e = setup({ target })
    const p = await prep(e, '2.0.0')
    assert.deepEqual(p.info.target, target)
    assert.deepEqual(e.kuroco.listModels(p.ref, 'synthetic-alpha').map((x) => x.id), ['syn-small', 'syn-large'])
    const a = e.kuroco.createAgent(p.ref, { pluginId: 'synthetic-alpha', hostDeps: deps })
    const ev = await collect(await a.start(req({ scenario: 'ok' })))
    expectFailed(ev, 'unsupported', 'target_mismatch')
    assert.deepEqual(ev.map((x) => [x.type, x.seq]), [['terminal', 0]])
    assert.equal(published(e.dir).length, 1)
  }
  assert.deepEqual(loads(), [])
  // ホスト自身の対象（runtime・libc を明示）は start できる
  const same = setup({ target: host })
  const ok = await collect(await (await agentFor(same)).start(req({ scenario: 'ok' })))
  assert.equal(last(ok).status, 'completed')
})

test('probe runs inside start; unavailable is reported as unsupported', async () => {
  const a = await agentFor(setup())
  expectFailed(await collect(await a.start(req({ scenario: 'ok' }, { settings: { simulateUnavailable: true } }))), 'unsupported', 'unavailable')
})

test('missing terminal is closed with a common failure', async () => {
  const ev = await collect(await (await agentFor(setup())).start(req({ scenario: 'missing-terminal' })))
  assert.deepEqual(texts(ev), ['no terminal follows'])
  expectFailed(ev, 'run', 'missing_terminal')
})

test('duplicate terminal and events after terminal never reach the host', async () => {
  const ev = await collect(await (await agentFor(setup())).start(req({ scenario: 'duplicate-terminal' })))
  assert.deepEqual(ev.map((x) => x.type), ['output', 'terminal'])
  assert.equal(last(ev).status, 'completed')
  assert.deepEqual(checkEventSequence(ev, 'r'), [])
})

test('invalid event ends the run as a contract failure', async () => {
  const ev = await collect(await (await agentFor(setup())).start(req({ scenario: 'invalid-event' })))
  assert.deepEqual(texts(ev), ['valid'])
  expectFailed(ev, 'contract', 'invalid_event')
})

test('exception midway: earlier events survive, then a failed terminal', async () => {
  const ev = await collect(await (await agentFor(setup())).start(req({ scenario: 'throw-midway' })))
  assert.deepEqual(texts(ev), ['before throw'])
  expectFailed(ev, 'run', 'plugin_threw')
})

test('exception at start is a start failure terminal', async () => {
  const ev = await collect(await (await agentFor(setup())).start(req({ scenario: 'start-throw' })))
  assert.deepEqual(ev.map((x) => x.type), ['terminal'])
  expectFailed(ev, 'start', 'start_failed')
})

test('interrupt ends a waiting run as cancelled; repeated interrupt and close are idempotent', async () => {
  const h = await (await agentFor(setup())).start(req({ scenario: 'wait' }))
  const done = collect(h)
  await h.interrupt(); await h.interrupt()
  await h.close(); await h.close()
  const ev = await done
  assert.equal(last(ev).status, 'cancelled')
  assert.deepEqual(checkEventSequence(ev, 'r'), [])
  await h.interrupt(); await h.close()
})

test('AbortSignal cancels a waiting run; an already aborted signal cancels before loading', async () => {
  resetLoads()
  const e = setup()
  const a = await agentFor(e)
  const pre = new AbortController()
  pre.abort()
  const ev0 = await collect(await a.start(req({ scenario: 'wait' }), pre.signal))
  assert.deepEqual(ev0.map((x) => [x.type, x.seq]), [['terminal', 0]])
  assert.equal(last(ev0).status, 'cancelled')
  assert.deepEqual(loads(), [])
  const ac = new AbortController()
  const h = await a.start(req({ scenario: 'wait' }), ac.signal)
  const done = collect(h)
  ac.abort()
  const ev = await done
  assert.equal(last(ev).status, 'cancelled')
  assert.deepEqual(checkEventSequence(ev, 'r'), [])
})

test('close alone releases a waiting run with exactly one cancelled terminal', async () => {
  const h = await (await agentFor(setup())).start(req({ scenario: 'wait' }))
  const done = collect(h)
  await h.close()
  const ev = await done
  assert.equal(last(ev).status, 'cancelled')
  assert.deepEqual(checkEventSequence(ev, 'r'), [])
})

test('send is exposed only when the manifest mode and the plugin both support it', async () => {
  const a = await agentFor(setup(), '2.0.0', 'synthetic-beta')
  const chat = await a.start(req({ scenario: 'echo', text: 'x' }))
  assert.equal(typeof chat.send, 'function')
  await chat.send?.('more')
  assert.equal((await a.start(req({ scenario: 'ok' }, { requestId: 'r-ok' }))).send, undefined)
  assert.equal((await a.start(req({ scenario: 'echo', text: 'x' }, { mode: 'batch', requestId: 'r-batch' }))).send, undefined)
  await chat.close()
  await rejectsWith(Promise.resolve().then(() => chat.send?.('late')), 'unsupported', 'not_running')
})

test('same module, concurrent runs keep output / cancel / approval isolated', async () => {
  resetLoads()
  const decisions: Record<string, boolean> = { 'a-a1': true, 'b-a1': false }
  const asked: string[] = []
  const hostDeps: HostDeps = {
    log: () => {},
    requestApproval: async (r) => {
      asked.push(`${r.requestId}:${r.approvalId}`)
      await new Promise((ok) => setTimeout(ok, r.requestId === 'a' ? 10 : 1))
      return { approved: decisions[r.approvalId] ?? false }
    },
  }
  const a = await agentFor(setup(), '2.0.0', 'synthetic-alpha', hostDeps)
  const [ra, rb, rc, rw] = await Promise.all([
    a.start(req({ scenario: 'approval' }, { requestId: 'a' })), a.start(req({ scenario: 'approval' }, { requestId: 'b' })),
    a.start(req({ scenario: 'echo', text: 'only-c' }, { requestId: 'c' })), a.start(req({ scenario: 'wait' }, { requestId: 'w' })),
  ])
  const wDone = collect(rw)
  const [ca, cb, cc] = await Promise.all([collect(ra), collect(rb), collect(rc)])
  assert.deepEqual(texts(ca), ['approved'])
  assert.deepEqual(texts(cb), ['denied'])
  assert.deepEqual(texts(cc), ['only-c'])
  assert.deepEqual(asked.sort(), ['a:a-a1', 'b:b-a1'])
  assert.deepEqual(checkEventSequence(ca, 'a'), [])
  assert.deepEqual(checkEventSequence(cb, 'b'), [])
  assert.deepEqual(checkEventSequence(cc, 'c'), [])
  const settled = await Promise.race([wDone.then(() => 'done'), new Promise((ok) => setTimeout(() => ok('pending'), 20))])
  assert.equal(settled, 'pending')
  await rw.interrupt()
  const cw = await wDone
  assert.equal(last(cw).status, 'cancelled')
  assert.deepEqual(checkEventSequence(cw, 'w'), [])
  assert.deepEqual(loads(), ['synthetic-alpha@2.0.0'])
})

// ---- review（kuroco-cap）項目 1〜7 の追加試験 ----
interface Hooks {
  atImport?: () => Promise<void>
  failImport?: boolean
  atProbe?: () => Promise<void>
  atStart?: () => Promise<void>
  atPending?: () => Promise<void>
  approvalResult?: string
}
const H = ((globalThis as { __kurocoHooks?: Hooks }).__kurocoHooks ??= {})
const resetHooks = (): void => { for (const k of Object.keys(H)) delete (H as Record<string, unknown>)[k] }
/** プラグイン側の処理を途中で止めておく門。reached は門に着いた時、release で通す。 */
function hold() {
  let reach = (): void => {}
  let open = (): void => {}
  const reached = new Promise<void>((ok) => { reach = ok })
  const gate = new Promise<void>((ok) => { open = ok })
  return { reached, release: (): void => { open() }, fn: (): Promise<void> => { reach(); return gate } }
}
const tick = (ms = 5): Promise<void> => new Promise((ok) => { setTimeout(ok, ms) })

/** 試験から globalThis.__kurocoHooks で操る合成プラグイン（alpha の入口と差し替える）。 */
const HOOKED = `
const G = (globalThis.__kurocoHooks ??= {})
if (G.atImport) await G.atImport()
if (G.failImport) throw new Error('synthetic import failure')
export default {
  create(deps) {
    return {
      async probe(_req, signal) {
        if (G.atProbe) await G.atProbe()
        if (signal && signal.aborted) throw new Error('probe saw abort')
        return { available: true }
      },
      async start(req, signal) {
        if (G.atStart) await G.atStart()
        if (signal && signal.aborted) throw new Error('start saw abort')
        const scenario = req.input.scenario
        let seq = 0
        const ev = (e) => ({ requestId: req.requestId, seq: seq++, ...e })
        let wake
        const woken = new Promise((r) => { wake = r })
        const ask = async (requestId) => {
          try { await deps.requestApproval({ requestId, approvalId: 'p1', summary: 'synthetic approval' }); return 'resolved' }
          catch (e) { return e.category + '/' + e.code }
        }
        async function* gen() {
          yield ev({ type: 'output', text: 'started' })
          if (scenario === 'ok') { yield ev({ type: 'terminal', status: 'completed' }); return }
          if (scenario === 'foreign-approval') {
            yield ev({ type: 'output', text: await ask(req.input.other) })
            yield ev({ type: 'terminal', status: 'completed' })
            return
          }
          if (scenario === 'terminal-with-pending-approval' || scenario === 'throw-with-pending-approval') {
            void ask(req.requestId).then((r) => { G.approvalResult = r })
            if (G.atPending) await G.atPending()
            if (scenario === 'throw-with-pending-approval') throw new Error('synthetic failure with a pending approval')
            yield ev({ type: 'terminal', status: 'completed' })
            return
          }
          if (scenario === 'pending-approval') G.approvalResult = await ask(req.requestId)
          await woken
          if (scenario === 'throw-after-interrupt') throw new Error('synthetic failure after interrupt')
          if (scenario === 'end-after-interrupt') return
          yield ev({ type: 'terminal', status: 'cancelled' })
        }
        return { events: gen(), async interrupt() { wake() }, async close() { wake() } }
      },
    }
  },
}
`
const hooked = (): Env => setup({ archive: (_v, en) => en.map((x) => (x.path.endsWith('alpha/index.mjs') ? { path: x.path, data: HOOKED } : x)) })

// 項目 1（A-1）
for (const phase of ['import', 'probe', 'start'] as const) {
  test(`abort during ${phase} ends the run as cancelled, not as a start failure`, async () => {
    resetHooks()
    const a = await agentFor(hooked())
    const g = hold()
    if (phase === 'import') { H.atImport = g.fn; H.failImport = true }
    else if (phase === 'probe') H.atProbe = g.fn
    else H.atStart = g.fn
    const ac = new AbortController()
    const starting = a.start(req({ scenario: 'ok' }), ac.signal)
    await g.reached
    ac.abort()
    g.release()
    const ev = await collect(await starting)
    assert.deepEqual(ev.map((x) => [x.type, x.seq]), [['terminal', 0]])
    assert.equal(last(ev).status, 'cancelled')
    assert.equal(last(ev).failure, undefined)
    resetHooks()
    if (phase !== 'import') {
      // 中断で終えた依頼の requestId は解放されていて、同じ agent で続けて使える
      assert.equal(last(await collect(await a.start(req({ scenario: 'ok' })))).status, 'completed')
    }
  })
}

test('import failure without an abort stays a load failure', async () => {
  resetHooks()
  const a = await agentFor(hooked())
  H.failImport = true
  const ev = await collect(await a.start(req({ scenario: 'ok' })))
  resetHooks()
  expectFailed(ev, 'load', 'import_failed')
})

// 項目 2（A-2）
test('start with a requestId that is already running on the agent returns a failed terminal run (no reject) and leaves the running one alone; the id is free again after the run ends', async () => {
  const a = await agentFor(setup())
  const h = await a.start(req({ scenario: 'wait' }))
  const done = collect(h)
  expectFailed(await collect(await a.start(req({ scenario: 'ok' }))), 'unsupported', 'duplicate_request_id')
  await h.close()
  assert.equal(last(await done).status, 'cancelled')
  assert.equal(last(await collect(await a.start(req({ scenario: 'ok' })))).status, 'completed')
})

test('approval request whose requestId is not running on the agent is rejected without asking the host', async () => {
  resetHooks()
  const asked: string[] = []
  const hostDeps: HostDeps = { log: () => {}, requestApproval: async (r) => { asked.push(r.requestId); return { approved: true } } }
  const a = await agentFor(hooked(), '2.0.0', 'synthetic-alpha', hostDeps)
  const ev = await collect(await a.start(req({ scenario: 'foreign-approval', other: 'not-running' })))
  assert.deepEqual(texts(ev), ['started', 'contract/approval_request_id'])
  assert.equal(last(ev).status, 'completed')
  // 終わった依頼の requestId も通さない
  const ev2 = await collect(await a.start(req({ scenario: 'foreign-approval', other: 'r' }, { requestId: 'r2' })))
  assert.deepEqual(texts(ev2), ['started', 'contract/approval_request_id'])
  assert.deepEqual(asked, [])
})

for (const how of ['interrupt', 'close', 'signal'] as const) {
  test(`a pending approval request is cancelled on ${how}`, async () => {
    resetHooks()
    let onAsk = (): void => {}
    const askedP = new Promise<void>((ok) => { onAsk = ok })
    const seen = { aborted: false }
    const hostDeps: HostDeps = {
      log: () => {},
      requestApproval: (_r, s) => new Promise<never>(() => {
        s?.addEventListener('abort', () => { seen.aborted = true }, { once: true })
        onAsk()
      }),
    }
    const a = await agentFor(hooked(), '2.0.0', 'synthetic-alpha', hostDeps)
    const ac = new AbortController()
    const h = await a.start(req({ scenario: 'pending-approval' }), ac.signal)
    const done = collect(h)
    await askedP
    if (how === 'interrupt') await h.interrupt()
    else if (how === 'close') await h.close()
    else ac.abort()
    const ev = await done
    await tick()
    assert.equal(last(ev).status, 'cancelled')
    assert.equal(seen.aborted, true)
    assert.equal(H.approvalResult, 'aborted/aborted')
    resetHooks()
  })
}

// 項目 3（A-3）
const afterInterrupt: Array<[string, string]> = [['throw-after-interrupt', 'plugin_threw'], ['end-after-interrupt', 'missing_terminal']]
for (const [scenario, code] of afterInterrupt) {
  test(`interrupt followed by ${scenario} is a failed terminal, not cancelled`, async () => {
    resetHooks()
    const h = await (await agentFor(hooked())).start(req({ scenario }))
    const done = collect(h)
    await h.interrupt()
    const ev = await done
    assert.deepEqual(texts(ev), ['started'])
    expectFailed(ev, 'run', code)
  })
}

// 項目 4（A-5）
test('store write failure is reported as fetch/store_write_failed and leaves no stage', async () => {
  const e = setup()
  writeFileSync(join(e.dir, 'packs'), 'not a directory')
  await rejectsWith(prep(e, '2.0.0'), 'fetch', 'store_write_failed')
  assert.deepEqual(staged(e.dir), [])
})

// 項目 5（A-6）
test('a corrupt stored pack is fetched again and replaced; later prepares reuse it', async () => {
  const e = setup()
  await prep(e, '2.0.0')
  const manifest = join(e.dir, 'packs', '2.0.0', TDIR, e.shas['2.0.0'] as string, 'plugins', 'alpha', 'manifest.json')
  const good = readFileSync(manifest, 'utf8')
  writeFileSync(manifest, '{')
  const k2 = e.make()
  const p = await k2.preparePlugin({ source: e.source, version: '2.0.0', target: T })
  assert.equal(server.count(e.archivePath('2.0.0')), 2)
  assert.equal(readFileSync(manifest, 'utf8'), good)
  assert.deepEqual(staged(e.dir), [])
  assert.deepEqual(published(e.dir), [`2.0.0/${TDIR}/${e.shas['2.0.0']}`])
  assert.equal(e.logs.some((l) => l.level === 'warn' && l.message.includes('store_corrupt')), true)
  const ev = await collect(await k2.createAgent(p.ref, { pluginId: 'synthetic-alpha', hostDeps: deps }).start(req({ scenario: 'ok' })))
  assert.equal(last(ev).status, 'completed')
  await e.make().preparePlugin({ source: e.source, version: '2.0.0', target: T })
  assert.equal(server.count(e.archivePath('2.0.0')), 2)
})

test('prepare sweeps stale tmp/stage-* and tmp/trash-* left by a crash; fresh and unrelated entries stay', async () => {
  const e = setup()
  const old = new Date(Date.now() - 60 * 60 * 1000)
  for (const [name, stale] of [['stage-old', true], ['trash-old', true], ['stage-fresh', false], ['other-old', true]] as Array<[string, boolean]>) {
    const d = join(e.dir, 'tmp', name)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'leftover'), 'x')
    if (stale) utimesSync(d, old, old)
  }
  await prep(e, '2.0.0')
  assert.deepEqual(staged(e.dir).sort(), ['other-old', 'stage-fresh'])
  assert.deepEqual(published(e.dir), [`2.0.0/${TDIR}/${e.shas['2.0.0']}`])
})

// 項目 6（A-7）
test('concurrent prepares that differ only in expectedDigest share one fetch; the digest is checked per call', async () => {
  const e = setup()
  const real = e.shas['2.0.0'] as string
  const wrong = 'e'.repeat(64)
  const r = await Promise.allSettled([prep(e, '2.0.0'), prep(e, '2.0.0', { expectedDigest: real }), prep(e, '2.0.0', { expectedDigest: wrong })])
  assert.deepEqual(r.map((x) => x.status), ['fulfilled', 'fulfilled', 'rejected'])
  const third = r[2]
  if (third?.status !== 'rejected') throw new Error('third prepare must be rejected')
  const reason = third.reason as KurocoError
  assert.equal(`${reason.category}/${reason.code}`, 'integrity/digest_mismatch')
  assert.equal(server.count(e.archivePath('2.0.0')), 1)
  assert.equal(server.count(`${e.prefix}/versions.json`), 1)
  // どの呼び出しとも合わない時は、アーカイブを取得しない
  const e2 = setup()
  const r2 = await Promise.allSettled([prep(e2, '2.0.0', { expectedDigest: wrong }), prep(e2, '2.0.0', { expectedDigest: 'd'.repeat(64) })])
  assert.deepEqual(r2.map((x) => x.status), ['rejected', 'rejected'])
  for (const x of r2) {
    if (x.status !== 'rejected') continue
    const err = x.reason as KurocoError
    assert.equal(`${err.category}/${err.code}`, 'integrity/digest_mismatch')
  }
  assert.equal(server.count(e2.archivePath('2.0.0')), 0)
  assert.deepEqual(published(e2.dir), [])
})

// 項目 7（A-11）
const dotSlash = (en: TarEntry[]): TarEntry[] => [{ path: './', type: '5' }, ...en.map((x) => ({ ...x, path: `./${x.path}` }))]

test('archive whose entries start with ./ (and a ./ entry itself) is accepted', async () => {
  resetLoads()
  const e = setup({ archive: (_v, en) => dotSlash(en) })
  const p = await prep(e, '2.0.0')
  assert.deepEqual(published(e.dir), [`2.0.0/${TDIR}/${e.shas['2.0.0']}`])
  assert.deepEqual(loads(), [])
  const ev = await collect(await e.kuroco.createAgent(p.ref, { pluginId: 'synthetic-alpha', hostDeps: deps }).start(req({ scenario: 'ok' })))
  assert.equal(last(ev).status, 'completed')
})

// macOS の bsdtar は拡張属性と mtime のために pax 拡張ヘッダー（type x）を出す。ustar 形式の物と、形式を指定しない物の両方を確かめる
for (const [label, fmt] of [['--format=ustar ', ['--format=ustar']], ['', []]] as Array<[string, string[]]>) test(`archive made with tar czf x.tar.gz ${label}-C dir . is accepted${label === '' ? ' (pax headers on macOS)' : ''}`, async () => {
  const e = setup({
    archive: (_v, en) => {
      const src = tmp('kuroco-tar-src-')
      for (const x of en) {
        const f = join(src, x.path)
        mkdirSync(dirname(f), { recursive: true })
        writeFileSync(f, x.data ?? '')
      }
      const out = join(tmp('kuroco-tar-out-'), 'x.tar.gz')
      if (label === '') {
        // 生のバイト列の拡張属性を付ける（macOS 以外では付かなくてよい）
        try { execFileSync('xattr', ['-wx', 'com.example.kuroco', 'ff00fe', join(src, 'index.json')], { stdio: 'ignore' }) } catch { /* 付けられない環境 */ }
      }
      execFileSync('tar', ['czf', out, ...fmt, '-C', src, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' }, stdio: 'ignore' })
      const gz = readFileSync(out)
      if (label === '' && process.platform === 'darwin') assert.ok(tarTypes(gz).includes('x'), 'expected pax headers from bsdtar')
      return gz
    },
  })
  const p = await prep(e, '2.0.0')
  assert.deepEqual(published(e.dir), [`2.0.0/${TDIR}/${e.shas['2.0.0']}`])
  const ev = await collect(await e.kuroco.createAgent(p.ref, { pluginId: 'synthetic-alpha', hostDeps: deps }).start(req({ scenario: 'ok' })))
  assert.equal(last(ev).status, 'completed')
})

// pax 拡張ヘッダー
const LF = String.fromCharCode(10)
/** アーカイブの各ヘッダーの typeflag を並べた文字列。 */
const tarTypes = (gz: Buffer): string => {
  const t = gunzipSync(gz)
  let s = ''
  for (let o = 0; o + 512 <= t.length && (t[o] ?? 0) !== 0;) {
    s += String.fromCharCode((t[o + 156] ?? 0) || 48)
    const size = parseInt(t.subarray(o + 124, o + 135).toString('latin1').trim() || '0', 8)
    o += 512 + Math.ceil(size / 512) * 512
  }
  return s
}
const paxRec = (k: string, v: string | Buffer): Buffer => {
  const body = Buffer.concat([Buffer.from(` ${k}=`), typeof v === 'string' ? Buffer.from(v) : v, Buffer.from(LF)])
  let len = body.length + String(body.length).length
  if (String(len).length + body.length !== len) len = body.length + String(len).length
  return Buffer.concat([Buffer.from(String(len)), body])
}
const paxX = (recs: Buffer[]): TarEntry => ({ path: 'PaxHeaders/x', type: 'x', data: Buffer.concat(recs) })
/** どの entry も、本当のパスを pax の path で渡す形にする（ヘッダーの名前は仮の物）。 */
const viaPax = (en: TarEntry[]): TarEntry[] => en.flatMap((x, i) => [paxX([paxRec('mtime', '1700000000.5'), paxRec('path', x.path)]), { ...x, path: `placeholder-${i}` }])
const extraFile: TarEntry = { path: 'ok.txt', data: 'x' }

test('pax headers: the path of an x header is applied (also a long path), other keys and a g header without path are ignored', async () => {
  resetLoads()
  const long = `plugins/alpha/extra/${Array.from({ length: 6 }, () => 'd'.repeat(50)).join('/')}/note.txt`
  const e = setup({
    archive: (_v, en) => [
      { path: 'PaxHeaders/g', type: 'g', data: paxRec('comment', 'made for a test') },
      ...viaPax([...en, { path: long, data: 'long' }]),
      paxX([paxRec('SCHILY.xattr.com.example.kuroco', Buffer.from([255, 0, 254]))]), { path: 'plugins/alpha/extra/bin.txt', data: 'b' },
    ],
  })
  const p = await prep(e, '2.0.0')
  assert.deepEqual(published(e.dir), [`2.0.0/${TDIR}/${e.shas['2.0.0']}`])
  const stored = (readdirSync(e.dir, { recursive: true }) as string[]).map((x) => x.split(String.fromCharCode(92)).join('/'))
  assert.ok(stored.some((x) => x.endsWith(long)), 'the long path is stored')
  assert.ok(!stored.some((x) => x.includes('placeholder-') || x.includes('PaxHeaders')), 'header names are not used')
  assert.deepEqual(loads(), [])
  const ev = await collect(await e.kuroco.createAgent(p.ref, { pluginId: 'synthetic-alpha', hostDeps: deps }).start(req({ scenario: 'ok' })))
  assert.equal(last(ev).status, 'completed')
})

test('pax headers count toward the entry limit', async () => {
  const n = packEntries('2.0.0', T).length
  const over = setup({ archive: (_v, en) => viaPax(en), limits: { maxEntries: n } })
  await rejectsWith(prep(over, '2.0.0'), 'integrity', 'too_many_entries')
  assert.deepEqual(published(over.dir), [])
  const fit = setup({ archive: (_v, en) => viaPax(en), limits: { maxEntries: n * 2 } })
  await prep(fit, '2.0.0')
  assert.equal(published(fit.dir).length, 1)
})

const badPax: Array<[string, NonNullable<SetupOpt['archive']>, string]> = [
  ['pax path with ..', (_v, en) => [...en, paxX([paxRec('path', '../evil.mjs')]), extraFile], 'tar_path'],
  ['pax path that is absolute', (_v, en) => [...en, paxX([paxRec('path', '/abs.mjs')]), extraFile], 'tar_path'],
  ['pax path that duplicates an entry', (_v, en) => [...en, paxX([paxRec('path', (en[0] as TarEntry).path)]), extraFile], 'tar_duplicate'],
  ['pax linkpath', (_v, en) => [...en, paxX([paxRec('linkpath', 'index.json')]), extraFile], 'tar_entry_type'],
  ['global pax header with path', (_v, en) => [{ path: 'PaxHeaders/g', type: 'g', data: paxRec('path', 'x') }, ...en], 'tar_pax'],
  ['global pax header with linkpath', (_v, en) => [{ path: 'PaxHeaders/g', type: 'g', data: paxRec('linkpath', 'index.json') }, ...en], 'tar_pax'],
  ['global pax header with size', (_v, en) => [{ path: 'PaxHeaders/g', type: 'g', data: paxRec('size', '1') }, ...en], 'tar_pax'],
  ['pax key that is not UTF-8', (_v, en) => [...en, paxX([Buffer.concat([Buffer.from('7 '), Buffer.from([255, 254, 61, 118, 10])])]), extraFile], 'tar_pax'],
  ['pax record with a wrong length', (_v, en) => [...en, paxX([Buffer.from(`99 path=a${LF}`)]), extraFile], 'tar_pax'],
  ['pax path that is not UTF-8', (_v, en) => [...en, paxX([paxRec('path', Buffer.from([97, 255, 254]))]), extraFile], 'tar_pax'],
  ['pax size that is not a number', (_v, en) => [...en, paxX([paxRec('size', '1x')]), extraFile], 'tar_pax'],
  ['pax header not followed by an entry', (_v, en) => [...en, paxX([paxRec('mtime', '1')])], 'tar_pax'],
]
for (const [name, archive, code] of badPax) {
  test(`reject archive: ${name} (nothing published)`, async () => {
    const e = setup({ archive })
    await rejectsWith(prep(e, '2.0.0'), 'integrity', code)
    assert.deepEqual(published(e.dir), [])
    assert.deepEqual(staged(e.dir), [])
  })
}

const badDotSlash: Array<[string, NonNullable<SetupOpt['archive']>, string]> = [
  ['traversal behind ./', (_v, en) => [...dotSlash(en), { path: './../evil.mjs', data: 'x' }], 'tar_path'],
  ['duplicate after ./ is normalized', (_v, en) => [...dotSlash(en), { path: (en[0] as TarEntry).path, data: 'x' }], 'tar_duplicate'],
  ['symlink behind ./', (_v, en) => [...dotSlash(en), { path: './plugins/link', type: '2', linkname: 'index.json' }], 'tar_entry_type'],
]
for (const [name, archive, code] of badDotSlash) {
  test(`reject archive: ${name} (nothing published)`, async () => {
    const e = setup({ archive })
    await rejectsWith(prep(e, '2.0.0'), 'integrity', code)
    assert.deepEqual(published(e.dir), [])
    assert.deepEqual(staged(e.dir), [])
  })
}

// GNU の長い名前（'L'）
const gnuL = (name: string | Buffer): TarEntry => ({ path: '././@LongLink', type: 'L', data: Buffer.concat([typeof name === 'string' ? Buffer.from(name) : name, Buffer.alloc(1)]) })
/** どの entry も、本当のパスを GNU の 'L' で渡す形にする（ヘッダーの名前は仮の物）。 */
const viaGnu = (en: TarEntry[]): TarEntry[] => en.flatMap((x, i) => [gnuL(x.path), { ...x, path: `placeholder-${i}` }])

test('GNU long name (L): the name is applied to the next entry (also a long path); a pax path wins over L', async () => {
  resetLoads()
  const long = `plugins/alpha/extra/${Array.from({ length: 6 }, () => 'd'.repeat(50)).join('/')}/note.txt`
  const e = setup({
    archive: (_v, en) => [
      ...viaGnu([...en, { path: long, data: 'long' }]),
      gnuL('plugins/alpha/extra/from-gnu.txt'), paxX([paxRec('path', 'plugins/alpha/extra/from-pax.txt')]), { path: 'placeholder-z', data: 'p' },
    ],
  })
  const p = await prep(e, '2.0.0')
  assert.deepEqual(published(e.dir), [`2.0.0/${TDIR}/${e.shas['2.0.0']}`])
  const stored = (readdirSync(e.dir, { recursive: true }) as string[]).map((x) => x.split(String.fromCharCode(92)).join('/'))
  assert.ok(stored.some((x) => x.endsWith(long)), 'the long path is stored')
  assert.ok(stored.some((x) => x.endsWith('extra/from-pax.txt')), 'the pax path is used')
  assert.ok(!stored.some((x) => x.includes('from-gnu') || x.includes('placeholder-') || x.includes('LongLink')), 'header names and the overridden L name are not used')
  assert.deepEqual(loads(), [])
  const ev = await collect(await e.kuroco.createAgent(p.ref, { pluginId: 'synthetic-alpha', hostDeps: deps }).start(req({ scenario: 'ok' })))
  assert.equal(last(ev).status, 'completed')
})

test('GNU long name headers count toward the entry limit', async () => {
  const n = packEntries('2.0.0', T).length
  const over = setup({ archive: (_v, en) => viaGnu(en), limits: { maxEntries: n } })
  await rejectsWith(prep(over, '2.0.0'), 'integrity', 'too_many_entries')
  assert.deepEqual(published(over.dir), [])
  const fit = setup({ archive: (_v, en) => viaGnu(en), limits: { maxEntries: n * 2 } })
  await prep(fit, '2.0.0')
  assert.equal(published(fit.dir).length, 1)
})

const gnuTarBin = ['tar', 'gtar'].find((b) => {
  try { return execFileSync(b, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).includes('GNU tar') } catch { return false }
})
test('archive made with GNU tar in its default (gnu) format with a path over 100 characters is accepted', async () => {
  if (gnuTarBin === undefined) throw new Error('unreachable: this test is skipped without GNU tar')
  const long = `plugins/alpha/extra/${Array.from({ length: 3 }, () => 'd'.repeat(60)).join('/')}/note.txt`
  const e = setup({
    archive: (_v, en) => {
      const src = tmp('kuroco-gnutar-src-')
      for (const x of [...en, { path: long, data: 'long' } as TarEntry]) {
        const f = join(src, x.path)
        mkdirSync(dirname(f), { recursive: true })
        writeFileSync(f, x.data ?? '')
      }
      const out = join(tmp('kuroco-gnutar-out-'), 'x.tar.gz')
      execFileSync(gnuTarBin, ['--format=gnu', '-czf', out, '-C', src, '.'], { stdio: 'ignore' })
      const gz = readFileSync(out)
      assert.ok(tarTypes(gz).includes('L'), 'expected GNU long name headers')
      return gz
    },
  })
  const p = await prep(e, '2.0.0')
  assert.deepEqual(published(e.dir), [`2.0.0/${TDIR}/${e.shas['2.0.0']}`])
  const stored = (readdirSync(e.dir, { recursive: true }) as string[]).map((x) => x.split(String.fromCharCode(92)).join('/'))
  assert.ok(stored.some((x) => x.endsWith(long)), 'the long path is stored')
  const ev = await collect(await e.kuroco.createAgent(p.ref, { pluginId: 'synthetic-alpha', hostDeps: deps }).start(req({ scenario: 'ok' })))
  assert.equal(last(ev).status, 'completed')
}, { skip: gnuTarBin === undefined ? 'no GNU tar on this machine' : false })

const badGnu: Array<[string, NonNullable<SetupOpt['archive']>, string]> = [
  ['GNU long name with ..', (_v, en) => [...en, gnuL('../evil.mjs'), extraFile], 'tar_path'],
  ['GNU long name that is absolute', (_v, en) => [...en, gnuL('/abs.mjs'), extraFile], 'tar_path'],
  ['GNU long name that duplicates an entry', (_v, en) => [...en, gnuL((en[0] as TarEntry).path), extraFile], 'tar_duplicate'],
  ['GNU long name not followed by an entry', (_v, en) => [...en, gnuL('a.txt')], 'tar_longname'],
  ['two GNU long name headers in a row', (_v, en) => [...en, gnuL('a.txt'), gnuL('b.txt'), extraFile], 'tar_longname'],
  ['GNU long name header without data', (_v, en) => [...en, { path: '././@LongLink', type: 'L' }, extraFile], 'tar_longname'],
  ['GNU long name that is empty', (_v, en) => [...en, gnuL(''), extraFile], 'tar_longname'],
  ['GNU long name with bytes after the NUL', (_v, en) => [...en, gnuL(Buffer.concat([Buffer.from('a.txt'), Buffer.from([0, 98])])), extraFile], 'tar_longname'],
  ['GNU long name that is not UTF-8', (_v, en) => [...en, gnuL(Buffer.from([97, 255, 254])), extraFile], 'tar_longname'],
  ['GNU long link name (K)', (_v, en) => [...en, { ...gnuL('index.json'), type: 'K' }, extraFile], 'tar_entry_type'],
]
for (const [name, archive, code] of badGnu) {
  test(`reject archive: ${name} (nothing published)`, async () => {
    const e = setup({ archive })
    await rejectsWith(prep(e, '2.0.0'), 'integrity', code)
    assert.deepEqual(published(e.dir), [])
    assert.deepEqual(staged(e.dir), [])
  })
}

// ---- 再 review（kuroco-cap）N-1〜N-4 の追加試験 ----
/** tar の中で名前が path のヘッダーの size 欄を 0 にして、チェックサムを直す（中身のバイト列は残す）。 */
function zeroHeaderSize(tar: Buffer, path: string): void {
  for (let o = 0; o + 512 <= tar.length && (tar[o] ?? 0) !== 0;) {
    const h = tar.subarray(o, o + 512)
    const size = parseInt(h.subarray(124, 135).toString('latin1'), 8)
    if (h.subarray(0, h.indexOf(0)).toString('utf8') === path) {
      h.write('00000000000', 124, 'latin1')
      h.fill(32, 148, 156)
      let sum = 0
      for (const b of h) sum += b
      h.write(`${sum.toString(8).padStart(6, '0')}${String.fromCharCode(0)} `, 148, 'latin1')
      return
    }
    o += 512 + Math.ceil(size / 512) * 512
  }
  throw new Error(`no tar header named ${path}`)
}

// N-3: pax の size
test('pax size is applied: an entry whose header size is 0 takes its size from the x header', async () => {
  const path = 'plugins/alpha/extra/sized.txt'
  const body = 'sized by pax'
  const build = (withPax: boolean): NonNullable<SetupOpt['archive']> => (_v, en) => {
    const tar = makeTar([...en, ...(withPax ? [paxX([paxRec('size', String(body.length))])] : []), { path, data: body }])
    zeroHeaderSize(tar, path)
    return gzipSync(tar)
  }
  const e = setup({ archive: build(true) })
  await prep(e, '2.0.0')
  assert.equal(readFileSync(join(e.dir, 'packs', '2.0.0', TDIR, e.shas['2.0.0'] as string, path), 'utf8'), body)
  // pax の size が無ければ、同じアーカイブは受け入れない（受理が pax の size による事の確認）
  const bare = setup({ archive: build(false) })
  await rejectsWith(prep(bare, '2.0.0'), 'integrity')
  assert.deepEqual(published(bare.dir), [])
})

test('pax headers and pax sizes count toward the extracted size limit', async () => {
  const base = packEntries('2.0.0', T).reduce((n, x) => n + Buffer.byteLength(x.data ?? ''), 0)
  const withHeader: NonNullable<SetupOpt['archive']> = (_v, en) => [...en, paxX([paxRec('comment', 'c'.repeat(4096))]), extraFile]
  const over = setup({ archive: withHeader, limits: { maxExtractedBytes: base + 1024 } })
  await rejectsWith(prep(over, '2.0.0'), 'integrity', 'extracted_too_large')
  assert.deepEqual(published(over.dir), [])
  assert.deepEqual(staged(over.dir), [])
  const fit = setup({ archive: withHeader, limits: { maxExtractedBytes: base + 8192 } })
  await prep(fit, '2.0.0')
  assert.equal(published(fit.dir).length, 1)
  // 同じ上限で、pax ヘッダーが無ければ通る
  const plain = setup({ archive: (_v, en) => [...en, extraFile], limits: { maxExtractedBytes: base + 1024 } })
  await prep(plain, '2.0.0')
  assert.equal(published(plain.dir).length, 1)
  // ヘッダーの size は 0 で、pax の size が上限を超える entry
  const big = 'plugins/alpha/extra/big.txt'
  const bySize = setup({
    archive: (_v, en) => {
      const tar = makeTar([...en, paxX([paxRec('size', '4096')]), { path: big, data: 'b'.repeat(4096) }])
      zeroHeaderSize(tar, big)
      return gzipSync(tar)
    },
    limits: { maxExtractedBytes: base + 1024 },
  })
  await rejectsWith(prep(bySize, '2.0.0'), 'integrity', 'extracted_too_large')
  assert.deepEqual(published(bySize.dir), [])
})

test('reject archive: pax size beyond the end of the archive (nothing published)', async () => {
  const e = setup({ archive: (_v, en) => [...en, paxX([paxRec('size', '999999999')]), extraFile] })
  await rejectsWith(prep(e, '2.0.0'), 'integrity', 'tar_truncated')
  assert.deepEqual(published(e.dir), [])
  assert.deepEqual(staged(e.dir), [])
})

// N-3: 重複 requestId・別 run の requestId
test('a start with a duplicate requestId does not touch the running run: its pending approval stays, interrupt and close of the failed handle do nothing, and the id stays taken', async () => {
  resetHooks()
  let onAsk = (): void => {}
  const askedP = new Promise<void>((ok) => { onAsk = ok })
  const seen = { aborted: false, asked: 0 }
  const hostDeps: HostDeps = {
    log: () => {},
    requestApproval: (_r, s) => new Promise<never>(() => {
      seen.asked++
      s?.addEventListener('abort', () => { seen.aborted = true }, { once: true })
      onAsk()
    }),
  }
  const a = await agentFor(hooked(), '2.0.0', 'synthetic-alpha', hostDeps)
  const h = await a.start(req({ scenario: 'pending-approval' }))
  const done = collect(h)
  await askedP
  const dup = await a.start(req({ scenario: 'ok' }))
  expectFailed(await collect(dup), 'unsupported', 'duplicate_request_id')
  await dup.interrupt()
  await dup.close()
  await tick(20)
  assert.equal(seen.aborted, false)
  assert.equal(H.approvalResult, undefined)
  assert.equal(await Promise.race([done.then(() => 'done'), tick(20).then(() => 'pending')]), 'pending')
  // 失敗した重複の後も、id は実行中の run の物のまま
  expectFailed(await collect(await a.start(req({ scenario: 'ok' }))), 'unsupported', 'duplicate_request_id')
  await h.interrupt()
  const ev = await done
  await tick()
  assert.equal(last(ev).status, 'cancelled')
  assert.equal(seen.aborted, true)
  assert.equal(seen.asked, 1)
  resetHooks()
})

test('approval request with the requestId of a run on another agent is rejected without asking the host; within one agent the check is against the set of running ids', async () => {
  resetHooks()
  const asked: string[] = []
  const hostDeps: HostDeps = { log: () => {}, requestApproval: async (r) => { asked.push(r.requestId); return { approved: true } } }
  const e = hooked()
  const p = await prep(e, '2.0.0')
  const a = e.kuroco.createAgent(p.ref, { pluginId: 'synthetic-alpha', hostDeps })
  const b = e.kuroco.createAgent(p.ref, { pluginId: 'synthetic-alpha', hostDeps })
  const hx = await a.start(req({ scenario: 'idle' }, { requestId: 'x' }))
  const xDone = collect(hx)
  // 別の agent で実行中の id は通さない
  const evB = await collect(await b.start(req({ scenario: 'foreign-approval', other: 'x' }, { requestId: 'y' })))
  assert.deepEqual(texts(evB), ['started', 'contract/approval_request_id'])
  assert.deepEqual(asked, [])
  // 同じ agent で実行中の別 run の id は通る（README: id の取り違えは plugin 側の責任）
  const evA = await collect(await a.start(req({ scenario: 'foreign-approval', other: 'x' }, { requestId: 'z' })))
  assert.deepEqual(texts(evA), ['started', 'resolved'])
  assert.deepEqual(asked, ['x'])
  await hx.interrupt()
  assert.equal(last(await xDone).status, 'cancelled')
  resetHooks()
})

// N-4: 終端時の保留中の承認要求
const pendingAtEnd: Array<[string, string]> = [['terminal-with-pending-approval', 'completed'], ['throw-with-pending-approval', 'failed']]
for (const [scenario, status] of pendingAtEnd) {
  test(`a pending approval request is cancelled when the run ends on its own (${scenario} -> ${status})`, async () => {
    resetHooks()
    let onAsk = (): void => {}
    const askedP = new Promise<void>((ok) => { onAsk = ok })
    const seen = { aborted: false }
    const hostDeps: HostDeps = {
      log: () => {},
      requestApproval: (_r, s) => new Promise<never>(() => {
        s?.addEventListener('abort', () => { seen.aborted = true }, { once: true })
        onAsk()
      }),
    }
    const a = await agentFor(hooked(), '2.0.0', 'synthetic-alpha', hostDeps)
    H.atPending = () => askedP
    const ev = await collect(await a.start(req({ scenario })))
    await tick()
    assert.deepEqual(texts(ev), ['started'])
    if (status === 'failed') expectFailed(ev, 'run', 'plugin_threw')
    else assert.equal(last(ev).status, status)
    assert.equal(seen.aborted, true)
    assert.equal(H.approvalResult, 'aborted/aborted')
    resetHooks()
  })
}

// N-1: 破損した置き場の置換の窓
function corruptStored(e: Env) {
  const root = join(e.dir, 'packs', '2.0.0', TDIR, e.shas['2.0.0'] as string)
  const manifest = join(root, 'plugins', 'alpha', 'manifest.json')
  const good = readFileSync(manifest, 'utf8')
  writeFileSync(manifest, '{')
  return { root, manifest, good }
}
/** アーカイブの取得の直前（破損の検出の後、公開の前）に atArchive を挟む Kuroco。別の準備の割り込みを模す。 */
const racing = (e: Env, atArchive: () => void) => createKuroco({
  store: { dir: e.dir, limits: LIMITS },
  resolveSourceAccess: (url: string) => {
    if (url.endsWith(e.archivePath('2.0.0'))) atArchive()
    return { allowed: true as const, ca: server.ca }
  },
  log: () => {},
})

test('corrupt stored pack: when another preparer has already replaced it with a valid one, that one is kept and used (not moved aside)', async () => {
  const e = setup()
  await prep(e, '2.0.0')
  const c = corruptStored(e)
  const marker = join(c.root, 'plugins', 'alpha', 'kept-by-the-other-preparer.txt')
  const k = racing(e, () => { writeFileSync(c.manifest, c.good); writeFileSync(marker, 'x') })
  const p = await k.preparePlugin({ source: e.source, version: '2.0.0', target: T })
  assert.equal(server.count(e.archivePath('2.0.0')), 2)
  assert.equal(existsSync(marker), true)
  assert.equal(readFileSync(c.manifest, 'utf8'), c.good)
  assert.deepEqual(staged(e.dir), [])
  assert.deepEqual(published(e.dir), [`2.0.0/${TDIR}/${e.shas['2.0.0']}`])
  const ev = await collect(await k.createAgent(p.ref, { pluginId: 'synthetic-alpha', hostDeps: deps }).start(req({ scenario: 'ok' })))
  assert.equal(last(ev).status, 'completed')
})

test('corrupt stored pack: when another preparer has already moved it away, the fetched pack is published', async () => {
  const e = setup()
  await prep(e, '2.0.0')
  const c = corruptStored(e)
  const k = racing(e, () => { rmSync(c.root, { recursive: true, force: true }) })
  const p = await k.preparePlugin({ source: e.source, version: '2.0.0', target: T })
  assert.equal(readFileSync(c.manifest, 'utf8'), c.good)
  assert.deepEqual(staged(e.dir), [])
  assert.deepEqual(published(e.dir), [`2.0.0/${TDIR}/${e.shas['2.0.0']}`])
  const ev = await collect(await k.createAgent(p.ref, { pluginId: 'synthetic-alpha', hostDeps: deps }).start(req({ scenario: 'ok' })))
  assert.equal(last(ev).status, 'completed')
})

test('corrupt stored pack: two Kuroco instances that both detect it end with one valid pack and no leftovers', async () => {
  const e = setup()
  await prep(e, '2.0.0')
  const c = corruptStored(e)
  const k1 = e.make()
  const k2 = e.make()
  const [p1, p2] = await Promise.all([
    k1.preparePlugin({ source: e.source, version: '2.0.0', target: T }), k2.preparePlugin({ source: e.source, version: '2.0.0', target: T }),
  ])
  assert.equal(server.count(e.archivePath('2.0.0')), 3)
  assert.equal(readFileSync(c.manifest, 'utf8'), c.good)
  assert.deepEqual(staged(e.dir), [])
  assert.deepEqual(published(e.dir), [`2.0.0/${TDIR}/${e.shas['2.0.0']}`])
  for (const [k, p] of [[k1, p1], [k2, p2]] as const) {
    const ev = await collect(await k.createAgent(p.ref, { pluginId: 'synthetic-alpha', hostDeps: deps }).start(req({ scenario: 'ok' })))
    assert.equal(last(ev).status, 'completed')
  }
})

// N-2: 中断した待機者の digest
test('the expectedDigest of an aborted waiter is dropped: when the remaining callers all mismatch, the archive is not fetched', async () => {
  const e = setup()
  const ac = new AbortController()
  const pA = prep(e, '2.0.0', { expectedDigest: e.shas['2.0.0'] as string, signal: ac.signal })
  const pB = prep(e, '2.0.0', { expectedDigest: 'e'.repeat(64) })
  ac.abort()
  const [ra, rb] = await Promise.allSettled([pA, pB])
  if (ra?.status !== 'rejected' || rb?.status !== 'rejected') throw new Error('both prepares must be rejected')
  assert.equal((ra.reason as KurocoError).category, 'aborted')
  const err = rb.reason as KurocoError
  assert.equal(`${err.category}/${err.code}`, 'integrity/digest_mismatch')
  assert.equal(server.count(`${e.prefix}/versions.json`), 1)
  assert.equal(server.count(e.archivePath('2.0.0')), 0)
  assert.deepEqual(published(e.dir), [])
})

// minor-2: ustar の prefix と GNU の長い名前
const EXTRA_DIR = 'plugins/alpha/extra'
const packHas = (e: Env, rel: string): boolean => existsSync(join(e.dir, 'packs', '2.0.0', TDIR, e.shas['2.0.0'] as string, rel))
const storedAll = (e: Env): string[] => (readdirSync(e.dir, { recursive: true }) as string[]).map((x) => x.split(String.fromCharCode(92)).join('/'))

test('ustar prefix is applied only when the magic is POSIX ustar; the same bytes in a GNU-format header are not read as a prefix', async () => {
  const e = setup({
    archive: (_v, en) => [
      ...en,
      { path: 'posix.txt', prefix: EXTRA_DIR, data: 'a' },
      { path: `${EXTRA_DIR}/gnu.txt`, prefix: '14371573013', gnu: true, data: 'b' },
    ],
  })
  await prep(e, '2.0.0')
  assert.equal(packHas(e, `${EXTRA_DIR}/posix.txt`), true)
  assert.equal(packHas(e, 'posix.txt'), false)
  assert.equal(packHas(e, `${EXTRA_DIR}/gnu.txt`), true)
  assert.ok(!storedAll(e).some((x) => x.includes('14371573013')), 'the GNU-format field is not used as a prefix')
})

test('ustar prefix together with a GNU long name: the long name wins and the prefix is not used', async () => {
  const e = setup({ archive: (_v, en) => [...en, gnuL(`${EXTRA_DIR}/from-l.txt`), { path: 'placeholder-p', prefix: 'unused-prefix', data: 'c' }] })
  await prep(e, '2.0.0')
  assert.equal(packHas(e, `${EXTRA_DIR}/from-l.txt`), true)
  assert.ok(!storedAll(e).some((x) => x.includes('unused-prefix') || x.includes('placeholder-p')), 'the prefix and the header name are not used')
})

test('pax header followed by a GNU long name (x then L): accepted, and the pax path wins', async () => {
  const e = setup({
    archive: (_v, en) => [...en, paxX([paxRec('path', `${EXTRA_DIR}/x-then-l-pax.txt`)]), gnuL(`${EXTRA_DIR}/x-then-l-gnu.txt`), { path: 'placeholder-q', data: 'd' }],
  })
  await prep(e, '2.0.0')
  assert.equal(packHas(e, `${EXTRA_DIR}/x-then-l-pax.txt`), true)
  assert.ok(!storedAll(e).some((x) => x.includes('x-then-l-gnu') || x.includes('placeholder-q')), 'the L name and the header name are not used')
})

test('GNU long name followed by a directory entry: the name is applied to the directory', async () => {
  const longDir = `${EXTRA_DIR}/${'d'.repeat(120)}`
  const e = setup({
    archive: (_v, en) => [...en, gnuL(`${longDir}/`), { path: 'placeholder-d/', type: '5' }, gnuL(`${longDir}/f.txt`), { path: 'placeholder-f', data: 'e' }],
  })
  await prep(e, '2.0.0')
  assert.equal(packHas(e, `${longDir}/f.txt`), true)
  assert.ok(!storedAll(e).some((x) => x.includes('placeholder-')), 'header names are not used')
})

test('reject archive: GNU long name for a directory, then a file with the same path (nothing published)', async () => {
  const e = setup({
    archive: (_v, en) => [...en, gnuL(`${EXTRA_DIR}/dd/`), { path: 'placeholder-d/', type: '5' }, gnuL(`${EXTRA_DIR}/dd`), { path: 'placeholder-e', data: 'x' }],
  })
  await rejectsWith(prep(e, '2.0.0'), 'integrity', 'tar_duplicate')
  assert.deepEqual(published(e.dir), [])
  assert.deepEqual(staged(e.dir), [])
})

// minor-1: 公開のやり直し（rename の直前に別の準備が割り込んだ時）
function publishFixture() {
  const store = tmp('kuroco-publish-')
  const dir = join(store, 'packs', 'v', 't', 's')
  return {
    store,
    dir,
    valid: (): boolean => existsSync(join(dir, 'ok.txt')),
    files: [{ path: 'ok.txt', data: Buffer.from('ok') }, { path: 'sub/a.txt', data: Buffer.from('a') }],
    tmpLeft: (): string[] => readdirSync(join(store, 'tmp')),
  }
}
const putBroken = (dir: string): void => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'broken.txt'), 'x') }

test('publish retry: a broken pack that appears at the destination just before the rename is moved aside and the publish is retried', () => {
  const f = publishFixture()
  putBroken(f.dir)
  const calls: string[] = []
  publishPack(f.store, f.files, f.dir, true, f.valid, {
    rename: (from, to) => {
      calls.push(to === f.dir ? 'publish' : 'aside')
      // 1 回目の公開の直前に、別の準備が壊れた物を置いた
      if (to === f.dir && calls.filter((c) => c === 'publish').length === 1) putBroken(f.dir)
      renameSync(from, to)
    },
  })
  assert.deepEqual(calls, ['aside', 'publish', 'aside', 'publish'])
  assert.equal(readFileSync(join(f.dir, 'ok.txt'), 'utf8'), 'ok')
  assert.equal(readFileSync(join(f.dir, 'sub', 'a.txt'), 'utf8'), 'a')
  assert.equal(existsSync(join(f.dir, 'broken.txt')), false)
  assert.deepEqual(f.tmpLeft(), [])
})

test('publish retry: when the rename fails and the destination is gone again (another preparer moved it aside), the publish is retried', () => {
  const f = publishFixture()
  putBroken(f.dir)
  let publishes = 0
  publishPack(f.store, f.files, f.dir, true, f.valid, {
    rename: (from, to) => {
      if (to === f.dir && publishes++ === 0) throw Object.assign(new Error('ENOTEMPTY: directory not empty'), { code: 'ENOTEMPTY' })
      renameSync(from, to)
    },
  })
  assert.equal(publishes, 2)
  assert.equal(readFileSync(join(f.dir, 'ok.txt'), 'utf8'), 'ok')
  assert.deepEqual(f.tmpLeft(), [])
})

test('publish retry: a valid pack that another preparer published just before the rename is kept (not moved aside)', () => {
  const f = publishFixture()
  putBroken(f.dir)
  const calls: string[] = []
  publishPack(f.store, f.files, f.dir, true, f.valid, {
    rename: (from, to) => {
      calls.push(to === f.dir ? 'publish' : 'aside')
      if (to === f.dir) { mkdirSync(f.dir, { recursive: true }); writeFileSync(join(f.dir, 'ok.txt'), 'other') }
      renameSync(from, to)
    },
  })
  assert.deepEqual(calls, ['aside', 'publish'])
  assert.equal(readFileSync(join(f.dir, 'ok.txt'), 'utf8'), 'other')
  assert.deepEqual(f.tmpLeft(), [])
})

test('publish retry: gives up with fetch/store_write_failed after a bounded number of attempts and leaves no stage', () => {
  const f = publishFixture()
  let publishes = 0
  throwsWith(() => publishPack(f.store, f.files, f.dir, true, f.valid, {
    rename: (from, to) => {
      if (to === f.dir) { publishes++; throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }) }
      renameSync(from, to)
    },
  }), 'fetch', 'store_write_failed')
  assert.equal(publishes, 4)
  assert.equal(existsSync(f.dir), false)
  assert.deepEqual(f.tmpLeft(), [])
})

// 仕様 §6.10 ケース 1 ほか: v1 のプラグインを、v2 を扱える runtime・ホストの実経路（createAgent → start）で動かす
test('6.10-1 v1 plugin through createAgent: Yes/No approval is the same with and without hostContractVersions [1, 2]; the handle is contract 1 and answerQuestion is question_unsupported; a host that reads only [2] gets host_contract_unsupported without the plugin being asked', async () => {
  const run = async (extra: Record<string, unknown>, approved: boolean) => {
    const asked: string[] = []
    const hostDeps: HostDeps = { log: () => {}, requestApproval: async (r) => { asked.push(r.approvalId); return { approved } } }
    const a = await agentFor(setup(), '2.0.0', 'synthetic-alpha', hostDeps)
    const h = await a.start({ ...req({ scenario: 'approval' }), ...extra } as StartRequest)
    const aq = await h.answerQuestion({ questionRequestId: 'q1', outcome: 'cancelled' } as never)
    const ev = await collect(h)
    return { ev, asked, ver: h.contractVersion, aq }
  }
  for (const approved of [true, false]) {
    const old = await run({}, approved)
    const neu = await run({ hostContractVersions: [1, 2], interaction: { approval: true, question: false } }, approved)
    for (const r of [old, neu]) {
      assert.deepEqual(texts(r.ev), [approved ? 'approved' : 'denied'])
      assert.equal(last(r.ev).status, 'completed')
      assert.deepEqual(r.asked, ['r-a1'])
      assert.deepEqual(checkEventSequence(r.ev, 'r'), [])
      assert.equal(r.ver, 1)
      assert.deepEqual([r.aq.accepted, r.aq.accepted ? '' : r.aq.code], [false, 'question_unsupported'])
    }
    assert.deepEqual(neu.ev.map((x) => x.type), old.ev.map((x) => x.type))
  }
  const only2 = await run({ hostContractVersions: [2] }, true)
  assert.equal(last(only2.ev).status, 'failed')
  assert.ok(JSON.stringify(last(only2.ev)).includes('host_contract_unsupported'), JSON.stringify(last(only2.ev)))
  assert.deepEqual(texts(only2.ev), [])
  assert.deepEqual(only2.asked, [])
})

const failed = (await runAll()) + (await (await import('./v2.js')).runV2Tests())
await server.close()
process.exit(failed === 0 ? 0 : 1)
