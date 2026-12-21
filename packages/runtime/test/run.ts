import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  KurocoError, checkEventSequence,
  type HostDeps, type LogEntry, type OutputEvent, type PrepareRequest, type RunEvent, type RunHandle, type SettingValue,
  type StartRequest, type Target, type TerminalEvent,
} from '@kuroco/contract'
import { createKuroco, detectHostTarget, type StoreLimits } from '../src/index.js'
import { assert, runAll, test } from './harness.js'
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
let siteNo = 0
function setup(o: SetupOpt = {}) {
  const prefix = `/${o.auth ? 'auth' : 'pub'}/s${siteNo++}`
  const dir = mkdtempSync(join(tmpdir(), 'kuroco-store-'))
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
  ['archive size', { maxArchiveBytes: 50 }, 'integrity', 'archive_too_large'],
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
  assert.equal((await a.start(req({ scenario: 'ok' }))).send, undefined)
  assert.equal((await a.start(req({ scenario: 'echo', text: 'x' }, { mode: 'batch' }))).send, undefined)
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

const failed = await runAll()
await server.close()
process.exit(failed === 0 ? 0 : 1)
