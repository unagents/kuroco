import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, symlinkSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { gzipSync } from 'node:zlib'
import { MESSAGE_KINDS, validateMessage, type Message, type Options, type PromptInput } from '@kuroco/contract'
import { kuroco as publicKuroco, type ModelInfo, type PlacementOptions } from '../src/index.js'
import { anonymousAccess, createIsolatedSdkForTest, githubLatestReleaseUrl } from '../src/sdk.js'
import * as sdkModule from '../src/sdk.js'
import * as runtimeEntry from '../src/index.js'
import { runAll, test } from './harness.js'
import { makeTar, startServer, type TarEntry } from './util.js'

// 公開 singleton（publicKuroco）の取得許可はどの export からも替えられない。自己署名の fixture を使う試験は、同じ実装の別 instance で行う
const { sdk: kuroco, setTestOverrides } = createIsolatedSdkForTest()

const runtimeName = (globalThis as { Bun?: { version: string } }).Bun ? 'bun' : `node ${process.versions.node}`
console.log(`runtime: ${runtimeName} (sdk)`)

const NL = String.fromCharCode(10)
const server = await startServer()
const CONTRACT_URL = new URL('../../../contract/dist/src/index.js', import.meta.url).href
const TEMPLATE = readFileSync(new URL('../../test/fixtures/agent.template.mjs', import.meta.url), 'utf8')
/** Framework を import せず、形だけを真似た export（旧試作の形）。 */
const NO_FRAMEWORK = 'const defineModel = (create) => (options) => { create(options); return { query() { return (async function* () {})() }, abort: async () => {} } }'
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')
const loads = (): string[] => ((globalThis as { __kurocoSdkLoads?: string[] }).__kurocoSdkLoads ??= [])
const temps: string[] = []
function tmp(prefix: string): string { const d = mkdtempSync(join(tmpdir(), prefix)); temps.push(d); return d }
process.on('exit', () => { for (const d of temps) { try { rmSync(d, { recursive: true, force: true }) } catch { /* 残す */ } } })

const codeOf = (e: unknown): string => (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'KurocoError' ? String((e as { code?: unknown }).code) : `not a KurocoError: ${String(e)}`)
async function rejects(run: () => unknown, code: string): Promise<void> {
  let err: unknown
  let threw = false
  try { await run() } catch (e) { err = e; threw = true }
  assert.ok(threw, `expected ${code}, but nothing was thrown`)
  assert.equal(codeOf(err), code)
}

interface Spec { name: string; file: string; models: Array<{ key: string; value: string }>; exports: Array<[exportName: string, value: string]>; framework?: boolean }
const A: Spec = { name: 'agent-a', file: 'agent-a.mjs', models: [{ key: 'Model A', value: 'model_a' }, { key: 'Model A (alias)', value: 'model_a' }], exports: [['Model A', 'model_a'], ['Model A (alias)', 'model_a']] }
const B: Spec = { name: 'agent-b', file: 'agent-b.mjs', models: [{ key: 'Model B', value: 'model-b' }], exports: [['Model B', 'model-b']] }
const C: Spec = { name: 'agent-c', file: 'dist/agent-c.mjs', models: [{ key: 'Model C', value: 'model-c' }], exports: [['Model C', 'model-c']] }

function agentFile(tag: string, s: Spec): string {
  const imp = s.framework === false ? NO_FRAMEWORK : `import { defineModel } from '${CONTRACT_URL}'`
  const lines = s.exports.map(([, value], i) => `const e${i} = make(${JSON.stringify(value)})`)
  lines.push(`export { ${s.exports.map(([name], i) => `e${i} as ${JSON.stringify(name)}`).join(', ')} }`)
  return TEMPLATE.replace('__IMPORT__', imp).replaceAll('__TAG__', tag).replace('__EXPORTS__', lines.join(NL))
}

interface AssetOpt { manifest?: (m: { version?: string; agents: Record<string, Record<string, unknown>> }) => void; entries?: (e: TarEntry[]) => TarEntry[] }
let assetNo = 0
function asset(tag: string, version: string, specs: Spec[], opt: AssetOpt = {}): { url: string; path: string; sha256: string; tgz: Buffer } {
  const manifest = { version, agents: Object.fromEntries(specs.map((s) => [s.name, { entry: `./${s.file}`, models: s.models, defaultModel: s.models[0]?.key }] as [string, Record<string, unknown>])) }
  opt.manifest?.(manifest)
  let entries: TarEntry[] = [{ path: 'manifest.json', data: JSON.stringify(manifest) }, ...specs.map((s) => ({ path: s.file, data: agentFile(tag, s) }))]
  if (opt.entries) entries = opt.entries(entries)
  const tgz = gzipSync(makeTar(entries))
  const path = `/a${assetNo++}/${tag}.tar.gz`
  server.routes.set(path, { body: tgz })
  return { url: server.origin + path, path, sha256: sha(tgz), tgz }
}

const allow = (url: string) => (url.startsWith(`${server.origin}/`) ? { allowed: true as const, ca: server.ca } : { allowed: false as const })
/** baseDir が公開 I/F の配置先。manifestPath・agentsDir は <baseDir>/.kuroco からの導出値（試験が中身を確かめるため）。 */
type Place = Required<PlacementOptions> & { manifestPath: string; agentsDir: string }
function place(): Place { const d = tmp('kuroco-sdk-'); return { baseDir: d, manifestPath: join(d, '.kuroco', 'agents.json'), agentsDir: join(d, '.kuroco', 'agents') } }
/** 試験ごとに、空の配置先を singleton の設定にする。 */
function fresh(): Place {
  const p = place()
  kuroco.configure(p.baseDir)
  setTestOverrides(null)
  setTestOverrides({ resolveSourceAccess: allow, resolveReleaseUrl: (repo) => `${repo}/releases/latest` })
  return p
}
const snap = (p: Place): string => (existsSync(p.manifestPath) ? readFileSync(p.manifestPath, 'utf8') : '(none)')
const registry = (p: Place): { agents: Record<string, { source: string; version: string; sha256: string; entry: string }> } => JSON.parse(readFileSync(p.manifestPath, 'utf8'))
function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(join(dir, d.name)) : [d.name]))
}

/** 利用側のコード。どの plugin・どのモデルでも同じ。 */
async function drive(name: string, options: Options, text: string, key?: string): Promise<Message[]> {
  const info = kuroco.agents[name]
  assert.ok(info, `agent not listed: ${name}`)
  const agent = await kuroco.createAgent(name, options)
  const make = agent[key ?? info.defaultModel]
  assert.ok(make, 'model factory not found')
  const { query } = make()
  const out: Message[] = []
  for await (const m of query({ prompt: text })) { assert.equal(validateMessage(m).ok, true); out.push(m) }
  return out
}
const texts = (ms: Message[]): string[] => ms.flatMap((m) => (m.kind === 'assistant_block' ? [m.text] : []))
const kinds = (ms: Message[]): string[] => ms.map((m) => m.kind)

function channel<T>(): AsyncIterable<T> & { push(v: T): void; close(): void } {
  const items: T[] = []
  let closed = false
  let wake: (() => void) | undefined
  return {
    push(v: T) { items.push(v); wake?.() },
    close() { closed = true; wake?.() },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (items.length > 0) { yield items.shift() as T; continue }
        if (closed) return
        await new Promise<void>((r) => { wake = r })
      }
    },
  }
}

test('sdk: 登録は取得・検証・配置・台帳への merge だけで、plugin を import しない', async () => {
  const p = fresh()
  const a = asset('t1', '1.0.0', [A, B])
  loads().length = 0
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  assert.deepEqual(loads(), [])
  assert.deepEqual(kuroco.listAgents(), ['agent-a', 'agent-b'])
  assert.deepEqual(kuroco.agents['agent-a']?.models, [{ key: 'Model A', value: 'model_a' }, { key: 'Model A (alias)', value: 'model_a' }])
  assert.equal(kuroco.agents['agent-a']?.defaultModel, 'Model A')
  assert.equal(kuroco.agents['toString'], undefined)
  const reg = registry(p)
  assert.equal(reg.agents['agent-a']?.version, '1.0.0')
  assert.equal(reg.agents['agent-a']?.source, a.url)
  assert.equal(reg.agents['agent-b']?.sha256, a.sha256)
  assert.equal(reg.agents['agent-a']?.entry, join(p.agentsDir, a.sha256, 'agent-a.mjs'))
  assert.ok(existsSync(reg.agents['agent-b']?.entry ?? ''))
  assert.equal(walk(join(p.agentsDir, '..')).includes('versions.json'), false)
  assert.equal(existsSync(`${p.manifestPath}.lock`), false)
  assert.deepEqual(loads(), [])
})

test('sdk: createAgent で初めて import し、key（別名を含む）でモデルを選んで実行する', async () => {
  fresh()
  const a = asset('t2', '1.0.0', [A, B])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  loads().length = 0
  const got = await drive('agent-a', { cwd: '/w1' }, 'hello')
  assert.deepEqual(loads(), ['t2'])
  assert.deepEqual(kinds(got), ['status', 'assistant_block', 'result'])
  assert.deepEqual(texts(got), ['t2|model_a|/w1|hello'])
  assert.ok(got.every((m) => m.sessionId === 'session-t2'))
  assert.deepEqual(texts(await drive('agent-a', {}, 'x', 'Model A (alias)')), ['t2|model_a||x'])
  assert.deepEqual(texts(await drive('agent-b', { sessionId: 's-b' }, 'y')), ['t2|model-b||y'])
  const agent = await kuroco.createAgent('agent-a', {})
  assert.equal(Object.getPrototypeOf(agent), null)
  assert.deepEqual(Object.keys(agent), ['Model A', 'Model A (alias)'])
  assert.equal(agent['then'], undefined)
  assert.equal(agent['toString'], undefined)
  assert.equal(Object.isFrozen(agent), true)
})

test('sdk: 別の plugin を同じ利用コードで動かせる', async () => {
  fresh()
  const a = asset('t3a', '1.0.0', [A, B])
  const c = asset('t3c', '3.1.0', [C])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  await kuroco.loadAgent(c.url, { sha256: c.sha256 })
  assert.deepEqual(kuroco.listAgents(), ['agent-a', 'agent-b', 'agent-c'])
  const results = await Promise.all(kuroco.listAgents().map((n) => drive(n, { cwd: '/same' }, 'ping')))
  assert.deepEqual(results.map(texts), [['t3a|model_a|/same|ping'], ['t3a|model-b|/same|ping'], ['t3c|model-c|/same|ping']])
  for (const r of results) assert.deepEqual(kinds(r), ['status', 'assistant_block', 'result'])
})

test('sdk: 並行する createAgent は options ごとに独立し、後からの変更を受けない', async () => {
  fresh()
  const a = asset('t4', '1.0.0', [A, B])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  const [x, y] = await Promise.all([drive('agent-a', { cwd: '/x', sessionId: 's-x' }, 'q1'), drive('agent-a', { cwd: '/y', sessionId: 's-y' }, 'q2', 'Model A (alias)')])
  assert.deepEqual(texts(x), ['t4|model_a|/x|q1'])
  assert.deepEqual(texts(y), ['t4|model_a|/y|q2'])
  assert.ok(x.every((m) => m.sessionId === 's-x') && y.every((m) => m.sessionId === 's-y'))
  const o: Options = { cwd: '/before' }
  const agent = await kuroco.createAgent('agent-a', o)
  o.cwd = '/after'
  const out: Message[] = []
  for await (const m of agent['Model A']!().query({ prompt: 'z' })) out.push(m)
  assert.deepEqual(texts(out), ['t4|model_a|/before|z'])
  // 同じ agent から作った 2 つの実体も互いに独立
  const m1 = agent['Model A']!()
  const m2 = agent['Model A']!()
  const both = await Promise.all([m1, m2].map(async (m, i) => { const r: Message[] = []; for await (const x2 of m.query({ prompt: `p${i}` })) r.push(x2); return texts(r) }))
  assert.deepEqual(both, [['t4|model_a|/before|p0'], ['t4|model_a|/before|p1']])
})

test('sdk: 継続入力、abort 後の続行、承認と拒否、resume、終端', async () => {
  fresh()
  const a = asset('t5', '1.0.0', [A, B])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  const asks: string[] = []
  let ok = true
  const input = channel<PromptInput>()
  const agent = await kuroco.createAgent('agent-a', {
    resume: 'prev-1',
    canUseTool: async (tool, _input, req) => { asks.push(`${tool}:${req.toolUseId ?? ''}`); return ok ? { behavior: 'allow' } : { behavior: 'deny', message: 'no' } },
  })
  const { query, abort } = agent['Model A']!()
  const it = query({ prompt: input })[Symbol.asyncIterator]()
  const next = async (): Promise<Message> => { const r = await it.next(); assert.equal(r.done, false); return r.value as Message }
  const take = async (n: number): Promise<Message[]> => { const out: Message[] = []; for (let i = 0; i < n; i++) out.push(await next()); return out }
  input.push({ text: 'wait' })
  assert.equal((await next()).kind, 'status')
  await abort()
  const r1 = await next()
  assert.ok(r1.kind === 'result' && r1.type === 'aborted')
  assert.equal(r1.sessionId, 'prev-1')
  input.push({ text: 'ask' })
  const t2 = await take(5)
  assert.deepEqual(kinds(t2), ['status', 'tool_call', 'tool_result', 'assistant_block', 'result'])
  assert.ok(t2[2]?.kind === 'tool_result' && t2[2].isError === false && t2[2].toolUseId === 'tool-2')
  ok = false
  input.push({ text: 'ask' })
  const t3 = await take(5)
  assert.ok(t3[2]?.kind === 'tool_result' && t3[2].isError === true && t3[2].outcome === 'denied' && t3[2].content === 'no')
  assert.ok(t3[4]?.kind === 'result' && t3[4].type === 'success')
  input.close()
  assert.equal((await it.next()).done, true)
  assert.deepEqual(asks, ['Bash:tool-2', 'Bash:tool-3'])
})

test('sdk: plugin の失敗と未対応の通知は、そのまま利用側へ届く', async () => {
  fresh()
  const a = asset('t6', '1.0.0', [A, B])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  assert.deepEqual(kinds(await drive('agent-a', {}, 'unsupported')), ['status', 'notice', 'assistant_block', 'result'])
  await rejects(() => drive('agent-a', {}, 'fail'), 'plugin_failed')
})

test('sdk: digest の不正・未指定、許可の無い取得元、https 以外は台帳を変えない', async () => {
  const p = fresh()
  const a = asset('t7', '1.0.0', [A, B])
  await rejects(() => kuroco.loadAgent(a.url, { sha256: '0'.repeat(64) }), 'sha256_mismatch')
  await rejects(() => kuroco.loadAgent(a.url), 'digest_required')
  await rejects(() => kuroco.loadAgent(a.url, { sha256: 'ABC' }), 'invalid_request')
  await rejects(() => kuroco.loadAgent(a.url.replace('https:', 'http:'), { sha256: a.sha256 }), 'not_https')
  await rejects(() => kuroco.loadAgent(`${a.url}?x=1`, { sha256: a.sha256 }), 'invalid_request')
  await rejects(() => kuroco.loadAgent(`${server.origin}/missing/x.tar.gz`, { sha256: a.sha256 }), 'http_status')
  assert.equal(snap(p), '(none)')
  assert.deepEqual(walk(p.agentsDir), [])
  setTestOverrides({ resolveSourceAccess: () => ({ allowed: false }) })
  await rejects(() => kuroco.loadAgent(a.url, { sha256: a.sha256 }), 'source_not_allowed')
  assert.equal(snap(p), '(none)')
  setTestOverrides({ resolveSourceAccess: allow })
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  const before = snap(p)
  server.routes.set(a.path, { body: asset('t7b', '2.0.0', [A]).tgz })
  await rejects(() => kuroco.loadAgent(a.url, { sha256: a.sha256 }), 'sha256_mismatch')
  assert.equal(snap(p), before)
  assert.deepEqual(texts(await drive('agent-a', {}, 'still')), ['t7|model_a||still'])
})

test('sdk: 別の配布元が同じエージェント名を取ろうとしたら失敗し、台帳を変えない', async () => {
  const p = fresh()
  const a = asset('t8', '1.0.0', [A, B])
  const other = asset('t8x', '9.0.0', [A, C])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  const before = snap(p)
  await rejects(() => kuroco.loadAgent(other.url, { sha256: other.sha256 }), 'agent_name_taken')
  assert.equal(snap(p), before)
  assert.deepEqual(kuroco.listAgents(), ['agent-a', 'agent-b'])
})

test('sdk: 同じ配布元の更新は台帳を差し替え、前の版で作った agent は動き続ける', async () => {
  const p = fresh()
  const a = asset('t9', '1.0.0', [A, B])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  const old = await kuroco.createAgent('agent-a', { cwd: '/old' })
  const v2 = asset('t9v2', '2.0.0', [A])
  server.routes.set(a.path, { body: v2.tgz })
  await kuroco.loadAgent(a.url, { sha256: v2.sha256 })
  assert.deepEqual(kuroco.listAgents(), ['agent-a'])
  assert.equal(registry(p).agents['agent-a']?.version, '2.0.0')
  assert.equal(registry(p).agents['agent-a']?.sha256, v2.sha256)
  assert.deepEqual(texts(await drive('agent-a', {}, 'new')), ['t9v2|model_a||new'])
  const out: Message[] = []
  for await (const m of old['Model A']!().query({ prompt: 'kept' })) out.push(m)
  assert.deepEqual(texts(out), ['t9|model_a|/old|kept'])
  assert.ok(existsSync(join(p.agentsDir, a.sha256, 'agent-b.mjs')))
})

test('sdk: 削除は台帳の定義だけを消し、同じアセットの他のエージェントを壊さない', async () => {
  const p = fresh()
  const a = asset('t10', '1.0.0', [A, B])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  await kuroco.removeAgent('agent-a')
  assert.deepEqual(kuroco.listAgents(), ['agent-b'])
  assert.equal(kuroco.agents['agent-a'], undefined)
  assert.deepEqual(texts(await drive('agent-b', {}, 'alive')), ['t10|model-b||alive'])
  await rejects(() => kuroco.createAgent('agent-a', {}), 'unknown_agent')
  await rejects(() => kuroco.removeAgent('agent-a'), 'unknown_agent')
  await kuroco.removeAgent('agent-b')
  assert.deepEqual(kuroco.listAgents(), [])
  assert.deepEqual(registry(p).agents, {})
  assert.equal(existsSync(`${p.manifestPath}.lock`), false)
})

test('sdk: 配置先の切替は明示した台帳だけを変え、既定の台帳と混ざらない', async () => {
  const p = fresh()
  const other = place()
  const a = asset('t11', '1.0.0', [A, B])
  await kuroco.loadAgent(a.url, { sha256: a.sha256, baseDir: other.baseDir })
  assert.deepEqual(kuroco.listAgents(), [])
  assert.equal(snap(p), '(none)')
  assert.deepEqual(walk(p.agentsDir), [])
  await rejects(() => kuroco.removeAgent('agent-b'), 'unknown_agent')
  await kuroco.removeAgent('agent-b', { baseDir: other.baseDir })
  kuroco.configure(other.baseDir)
  assert.deepEqual(kuroco.listAgents(), ['agent-a'])
  assert.deepEqual(texts(await drive('agent-a', {}, 'moved')), ['t11|model_a||moved'])
  await rejects(() => kuroco.loadAgent(a.url, { sha256: a.sha256, baseDir: 'relative' }), 'invalid_config')
  await rejects(() => kuroco.configure('relative'), 'invalid_config')
  await rejects(() => kuroco.configure({ other: 1 } as never), 'invalid_config')
})

test('sdk: 台帳を cache しない（別プロセスの更新・削除がすぐ見える）、壊れた台帳は明示的に失敗する', async () => {
  const p = fresh()
  const a = asset('t12', '1.0.0', [A, B])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  const reg = registry(p) as { agents: Record<string, unknown> }
  delete reg.agents['agent-b']
  writeFileSync(p.manifestPath, JSON.stringify({ schemaVersion: 1, ...reg }))
  assert.deepEqual(kuroco.listAgents(), ['agent-a'])
  assert.equal(kuroco.agents['agent-b'], undefined)
  writeFileSync(p.manifestPath, '{ broken')
  await rejects(() => kuroco.listAgents(), 'invalid_registry')
  await rejects(() => kuroco.loadAgent(a.url, { sha256: a.sha256 }), 'invalid_registry')
  assert.equal(snap(p), '{ broken')
  rmSync(p.manifestPath)
  assert.deepEqual(kuroco.listAgents(), [])
})

test('sdk: 並行する登録で既存の登録を失わない', async () => {
  const p = fresh()
  const a = asset('t13a', '1.0.0', [A, B])
  const c = asset('t13c', '1.0.0', [C])
  await Promise.all([kuroco.loadAgent(a.url, { sha256: a.sha256 }), kuroco.loadAgent(c.url, { sha256: c.sha256 }), kuroco.loadAgent(a.url, { sha256: a.sha256 })])
  assert.deepEqual(kuroco.listAgents(), ['agent-a', 'agent-b', 'agent-c'])
  await Promise.all([kuroco.removeAgent('agent-a'), kuroco.removeAgent('agent-c')])
  assert.deepEqual(kuroco.listAgents(), ['agent-b'])
  assert.equal(existsSync(`${p.manifestPath}.lock`), false)
  assert.deepEqual(readdirSync(join(p.manifestPath, '..')).filter((n) => n.endsWith('.tmp')), [])
})

test('sdk: repo URL は現在のリリースから対象 OS/CPU のアセットを 1 つに決める', async () => {
  const p = fresh()
  const a = asset('t14', '1.0.0', [A, B])
  const mine = `plug-${process.platform}-${process.arch}.tar.gz`
  const rel = (path: string, assets: unknown[]): string => { server.routes.set(`${path}/releases/latest`, { body: JSON.stringify({ tag_name: 'v1', assets }) }); return server.origin + path }
  const good = { name: mine, browser_download_url: a.url, digest: `sha256:${a.sha256}` }
  const foreign = { name: 'plug-plan9-mips.tar.gz', browser_download_url: `${server.origin}/missing/x.tar.gz`, digest: `sha256:${'1'.repeat(64)}` }
  const repo = rel('/repo/r1', [foreign, good, { name: 'notes.txt', browser_download_url: `${server.origin}/n` }])
  await kuroco.loadAgent(repo)
  assert.deepEqual(kuroco.listAgents(), ['agent-a', 'agent-b'])
  assert.equal(registry(p).agents['agent-a']?.source, repo)
  assert.deepEqual(texts(await drive('agent-b', {}, 'rel')), ['t14|model-b||rel'])
  const before = snap(p)
  await rejects(() => kuroco.loadAgent(rel('/repo/r2', [good, { ...good, name: `alt-${mine}` }])), 'asset_ambiguous')
  await rejects(() => kuroco.loadAgent(rel('/repo/r3', [foreign])), 'asset_not_found')
  await rejects(() => kuroco.loadAgent(rel('/repo/r4', [{ name: mine, browser_download_url: a.url }])), 'digest_required')
  await rejects(() => kuroco.loadAgent(rel('/repo/r5', [good]), { sha256: '2'.repeat(64) }), 'digest_mismatch')
  await rejects(() => kuroco.loadAgent(rel('/repo/r6', [{ ...good, digest: `sha256:${'3'.repeat(64)}` }])), 'sha256_mismatch')
  await rejects(() => kuroco.loadAgent(rel('/repo/r7', [good]), { asset: 'none.tar.gz' }), 'asset_not_found')
  server.routes.set('/repo/r8/releases/latest', { body: 'not json' })
  await rejects(() => kuroco.loadAgent(`${server.origin}/repo/r8`), 'invalid_release')
  assert.equal(snap(p), before)
  // 名前に OS/CPU を含まないアセットは、明示すれば使える（別の配布元なので名前の衝突になる）
  const c = asset('t14c', '1.0.0', [C])
  await kuroco.loadAgent(rel('/repo/r9', [{ name: 'universal.tar.gz', browser_download_url: c.url, digest: `sha256:${c.sha256}` }]), { asset: 'universal.tar.gz' })
  assert.deepEqual(kuroco.listAgents(), ['agent-a', 'agent-b', 'agent-c'])
  assert.equal(githubLatestReleaseUrl('https://github.com/o/r'), 'https://api.github.com/repos/o/r/releases/latest')
  assert.equal(githubLatestReleaseUrl('https://github.com/o/r.git'), 'https://api.github.com/repos/o/r/releases/latest')
  await rejects(() => githubLatestReleaseUrl('https://example.com/o/r'), 'unsupported_source')
  await rejects(() => githubLatestReleaseUrl('https://github.com/o'), 'unsupported_source')
})

test('sdk: 不正なアセット（manifest・入口・パス・リンク）は登録しない', async () => {
  const p = fresh()
  const cases: Array<[string, AssetOpt]> = [
    ['invalid_manifest', { manifest: (m) => { (m.agents['agent-a'] as { models: unknown }).models = [{ key: 'then', value: 'v' }]; m.agents['agent-a']!['defaultModel'] = 'then' } }],
    ['invalid_manifest', { manifest: (m) => { (m.agents['agent-a'] as { models: unknown }).models = [{ key: 'K', value: 'v' }, { key: 'K', value: 'w' }]; m.agents['agent-a']!['defaultModel'] = 'K' } }],
    ['invalid_manifest', { manifest: (m) => { m.agents['agent-a']!['defaultModel'] = 'none' } }],
    ['invalid_manifest', { manifest: (m) => { m.agents['agent-a']!['entry'] = '../agent-a.mjs' } }],
    ['invalid_manifest', { manifest: (m) => { delete m.version } }],
    ['invalid_manifest', { manifest: (m) => { m.agents = {} } }],
    ['entrypoint_missing', { manifest: (m) => { m.agents['agent-a']!['entry'] = './other.mjs' } }],
    ['manifest_missing', { entries: (e) => e.filter((x) => x.path !== 'manifest.json') }],
    ['invalid_manifest', { entries: (e) => e.map((x) => (x.path === 'manifest.json' ? { ...x, data: '{ broken' } : x)) }],
    ['tar_entry_type', { entries: (e) => [...e, { path: 'link.mjs', type: '2', linkname: '/etc/passwd' }] }],
    ['tar_path', { entries: (e) => [...e, { path: '../escape.mjs', data: 'x' }] }],
  ]
  for (const [code, opt] of cases) {
    const bad = asset('t15', '1.0.0', [A, B], opt)
    await rejects(() => kuroco.loadAgent(bad.url, { sha256: bad.sha256 }), code)
  }
  assert.equal(snap(p), '(none)')
  assert.deepEqual(kuroco.listAgents(), [])
  await rejects(async () => { const g = Buffer.from('not gzip'); server.routes.set('/raw/x.tar.gz', { body: g }); await kuroco.loadAgent(`${server.origin}/raw/x.tar.gz`, { sha256: sha(g) }) }, 'invalid_gzip')
  setTestOverrides({ limits: { maxArchiveBytes: 64 } })
  const big = asset('t15big', '1.0.0', [A])
  await rejects(() => kuroco.loadAgent(big.url, { sha256: big.sha256 }), 'archive_too_large')
  setTestOverrides({ limits: { maxArchiveBytes: 1 << 24 } })
  assert.equal(snap(p), '(none)')
})

test('sdk: Framework を実行時 import していない export・欠けた export・壊れた入口を createAgent が拒否する', async () => {
  fresh()
  const fake = asset('t16fake', '1.0.0', [{ ...A, framework: false }])
  loads().length = 0
  await kuroco.loadAgent(fake.url, { sha256: fake.sha256 })
  assert.deepEqual(loads(), [])
  await rejects(() => kuroco.createAgent('agent-a', {}), 'invalid_export')
  await kuroco.removeAgent('agent-a')
  const missing = asset('t16miss', '1.0.0', [{ ...B, exports: [['other', 'model-b']] }])
  await kuroco.loadAgent(missing.url, { sha256: missing.sha256 })
  await rejects(() => kuroco.createAgent('agent-b', {}), 'invalid_export')
  await kuroco.removeAgent('agent-b')
  // value（実モデル名）だけの export は、key の export の代わりにならない
  const valueOnly = asset('t16value', '1.0.0', [{ ...B, exports: [['model-b', 'model-b']] }])
  await kuroco.loadAgent(valueOnly.url, { sha256: valueOnly.sha256 })
  await rejects(() => kuroco.createAgent('agent-b', {}), 'invalid_export')
  await kuroco.removeAgent('agent-b')
  // 別名にも、それ自身の key の export が要る
  const aliasMissing = asset('t16alias', '1.0.0', [{ ...A, exports: [['Model A', 'model_a']] }])
  await kuroco.loadAgent(aliasMissing.url, { sha256: aliasMissing.sha256 })
  await rejects(() => kuroco.createAgent('agent-a', {}), 'invalid_export')
  await kuroco.removeAgent('agent-a')
  const broken = asset('t16broken', '1.0.0', [C], { entries: (e) => e.map((x) => (x.path === C.file ? { ...x, data: 'import \'./nothing-here.mjs\'' } : x)) })
  await kuroco.loadAgent(broken.url, { sha256: broken.sha256 })
  await rejects(() => kuroco.createAgent('agent-c', {}), 'import_failed')
})

test('sdk: createAgent は未登録の名前・モデル指定の混入・不正な options を拒否する', async () => {
  fresh()
  const a = asset('t17', '1.0.0', [A, B])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  await rejects(() => kuroco.createAgent('nobody', {}), 'unknown_agent')
  await rejects(() => kuroco.createAgent('toString', {}), 'unknown_agent')
  await rejects(() => kuroco.createAgent('agent-a', { model: 'Model A' } as unknown as Options), 'invalid_options')
  await rejects(() => kuroco.createAgent('agent-a', { then: () => {} } as unknown as Options), 'invalid_options')
  await rejects(() => kuroco.createAgent('agent-a', undefined as unknown as Options), 'invalid_options')
  await rejects(() => kuroco.createAgent(1 as unknown as string, {}), 'invalid_request')
})

test('sdk: 台帳の entry が配置先の digest の dir から外れる・link を通る時は import しない', async () => {
  const p = fresh()
  const a = asset('t18', '1.0.0', [A])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  const good = snap(p)
  const entry = registry(p).agents['agent-a']?.entry as string
  const outside = join(tmp('kuroco-sdk-out-'), 'evil.mjs')
  writeFileSync(outside, `;(globalThis.__kurocoSdkLoads ??= []).push('evil'); export {}`)
  const rewrite = (change: (agent: { entry: string; sha256: string }) => void): void => {
    const r = JSON.parse(good) as { agents: Record<string, { entry: string; sha256: string }> }
    change(r.agents['agent-a'] as { entry: string; sha256: string })
    writeFileSync(p.manifestPath, JSON.stringify(r))
  }
  loads().length = 0
  // 配置先の外の絶対 path
  rewrite((x) => { x.entry = outside })
  await rejects(() => kuroco.createAgent('agent-a', {}), 'entry_untrusted')
  // 正規化されていない path（.. で digest の dir を出入りする）
  rewrite((x) => { x.entry = `${dirname(entry)}/../${a.sha256}/agent-a.mjs` })
  await rejects(() => kuroco.createAgent('agent-a', {}), 'entry_untrusted')
  // digest と entry の dir が合わない
  rewrite((x) => { x.sha256 = 'f'.repeat(64) })
  await rejects(() => kuroco.createAgent('agent-a', {}), 'entry_untrusted')
  // 台帳は正しいが、入口が配置先の外への link に差し替えられている
  writeFileSync(p.manifestPath, good)
  rmSync(entry)
  symlinkSync(outside, entry)
  await rejects(() => kuroco.createAgent('agent-a', {}), 'entry_untrusted')
  // 入口が無い
  rmSync(entry)
  await rejects(() => kuroco.createAgent('agent-a', {}), 'entry_untrusted')
  assert.deepEqual(loads(), [])
  assert.equal(existsSync(outside), true)
})

test('sdk: 入れ子の options（env・mcpServers・allowedTools）は生成ごとに独立し、plugin からも呼び出し側からも汚染されない', async () => {
  fresh()
  const a = asset('t19', '1.0.0', [A])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  type Seen = { frozen: number; env: Record<string, string>; mcpServers: { s: { command: string; args: string[] } }; allowedTools?: string[] }
  const ask = async (agent: Awaited<ReturnType<typeof kuroco.createAgent>>): Promise<Seen> => {
    const r: Message[] = []
    for await (const m of agent['Model A']!().query({ prompt: 'options' })) r.push(m)
    return JSON.parse(texts(r)[0] as string) as Seen
  }
  const env: Record<string, string> = { A: '1' }
  const mcp = { s: { command: 'x', args: ['a'] } }
  const tools = ['Bash']
  const a1 = await kuroco.createAgent('agent-a', { env, mcpServers: mcp, allowedTools: tools })
  // 呼び出し側が、共有している入れ子の値を後から変える
  env['A'] = 'changed'
  mcp.s.args.push('later')
  tools.push('Edit')
  const a2 = await kuroco.createAgent('agent-a', { env, mcpServers: mcp })
  const want1 = { frozen: 2, env: { A: '1' }, mcpServers: { s: { command: 'x', args: ['a'] } }, allowedTools: ['Bash'] }
  // 同じ agent の 2 つの実体と、別の options の agent を並行に動かす。plugin は毎回書き換えを試みる
  const [s1, s1b, s2] = await Promise.all([ask(a1), ask(a1), ask(a2)])
  assert.deepEqual(s1, want1)
  assert.deepEqual(s1b, want1)
  assert.deepEqual(s2, { frozen: 2, env: { A: 'changed' }, mcpServers: { s: { command: 'x', args: ['a', 'later'] } } })
  assert.deepEqual(await ask(a1), want1)
  // 呼び出し側の object は凍結も汚染もされない
  assert.equal(Object.isFrozen(env) || Object.isFrozen(mcp) || Object.isFrozen(mcp.s.args) || Object.isFrozen(tools), false)
  assert.deepEqual(env, { A: 'changed' })
  assert.deepEqual(mcp.s.args, ['a', 'later'])
})

test('sdk: 残った lock は古くても奪わず、待ち時間を越えたら台帳を変えずに失敗する（止まっていた所有者の再開で壊れない）', async () => {
  const p = fresh()
  const a = asset('t20a', '1.0.0', [A, B])
  const c = asset('t20c', '1.0.0', [C])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  const before = snap(p)
  const lock = `${p.manifestPath}.lock`
  // 止まっている（または落ちた）所有者の lock。時刻で奪う実装なら必ず奪う古さ（1 時間前）にする
  writeFileSync(lock, '99999.paused-owner' + NL)
  const old = new Date(Date.now() - 3600_000)
  utimesSync(lock, old, old)
  const t0 = Date.now()
  let loadErr: unknown
  await Promise.all([
    kuroco.loadAgent(c.url, { sha256: c.sha256 }).then(() => { loadErr = 'not thrown' }, (e: unknown) => { loadErr = e }),
    rejects(() => kuroco.removeAgent('agent-b'), 'registry_locked'),
  ])
  assert.equal(codeOf(loadErr), 'registry_locked')
  assert.ok(String((loadErr as Error).message).includes('paused-owner') && String((loadErr as Error).message).includes(lock))
  assert.ok(Date.now() - t0 >= 10000, 'must wait the full lock wait before failing')
  assert.equal(snap(p), before)
  assert.equal(readFileSync(lock, 'utf8'), '99999.paused-owner' + NL)
  assert.deepEqual(kuroco.listAgents(), ['agent-a', 'agent-b'])
  // 所有者が再開して自分の更新を書き、lock を外す。以後の更新はその結果の上に merge される
  const r = JSON.parse(before) as { agents: Record<string, unknown> }
  delete r.agents['agent-b']
  writeFileSync(p.manifestPath, JSON.stringify(r))
  rmSync(lock)
  await kuroco.loadAgent(c.url, { sha256: c.sha256 })
  assert.deepEqual(kuroco.listAgents(), ['agent-a', 'agent-c'])
  assert.equal(existsSync(lock), false)
})

test('sdk: 更新が失敗しても lock を残さず、次の更新が通る', async () => {
  const p = fresh()
  const a = asset('t21', '1.0.0', [A, B])
  const lock = `${p.manifestPath}.lock`
  // 配置先の <baseDir>/.kuroco は初回の登録まで無いので、壊れた台帳を置く前に作る
  mkdirSync(dirname(p.manifestPath), { recursive: true })
  writeFileSync(p.manifestPath, '{ broken')
  await rejects(() => kuroco.loadAgent(a.url, { sha256: a.sha256 }), 'invalid_registry')
  assert.equal(existsSync(lock), false)
  rmSync(p.manifestPath)
  let threw = false
  try { await kuroco.loadAgent(a.url, { sha256: 'e'.repeat(64) }) } catch { threw = true }
  assert.ok(threw)
  assert.equal(existsSync(lock), false)
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  assert.deepEqual(kuroco.listAgents(), ['agent-a', 'agent-b'])
  assert.equal(existsSync(lock), false)
})

test('sdk: 別プロセスどうしの並行する登録・削除でも台帳を壊さず、登録を失わない', async () => {
  const p = fresh()
  const script = join(tmp('kuroco-sdk-child-'), 'child.mjs')
  writeFileSync(script, [
    `import { createIsolatedSdkForTest } from ${JSON.stringify(new URL('../src/sdk.js', import.meta.url).href)}`,
    `const j = JSON.parse(process.env.KUROCO_CHILD)`,
    'const { sdk: kuroco, setTestOverrides } = createIsolatedSdkForTest()',
    'kuroco.configure(j.baseDir)',
    'setTestOverrides({ resolveSourceAccess: () => ({ allowed: true, ca: j.ca }), resolveReleaseUrl: (r) => r + "/releases/latest" })',
    `await kuroco.loadAgent(j.url, { sha256: j.sha256 })`,
    `for (const n of j.remove) await kuroco.removeAgent(n)`,
  ].join(NL) + NL)
  const ca: unknown = server.ca
  const caText = Array.isArray(ca) ? ca.map(String).join(NL) : String(ca)
  const N = 6
  const run = (i: number): Promise<{ code: number | null; err: string }> => {
    const s: Spec = { name: `agent-p${i}`, file: `p${i}.mjs`, models: [{ key: 'M', value: 'm' }], exports: [['M', 'm']] }
    const extra: Spec = { name: `agent-x${i}`, file: `x${i}.mjs`, models: [{ key: 'M', value: 'm' }], exports: [['M', 'm']] }
    const as = asset(`t22-${i}`, '1.0.0', [s, extra])
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [script], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, KUROCO_CHILD: JSON.stringify({ ...p, ca: caText, url: as.url, sha256: as.sha256, remove: [`agent-x${i}`] }) } })
      let err = ''
      child.stderr.on('data', (d: Buffer) => { err += d.toString('utf8') })
      child.on('close', (code) => { resolve({ code, err }) })
    })
  }
  const own = asset('t22-own', '1.0.0', [A])
  const [results] = await Promise.all([Promise.all(Array.from({ length: N }, (_, i) => run(i))), kuroco.loadAgent(own.url, { sha256: own.sha256 })])
  for (const r of results) assert.equal(r.code, 0, r.err.slice(0, 600))
  assert.deepEqual(kuroco.listAgents(), ['agent-a', ...Array.from({ length: N }, (_, i) => `agent-p${i}`)])
  assert.equal(Object.keys(registry(p).agents).length, N + 1)
  assert.equal(existsSync(`${p.manifestPath}.lock`), false)
  assert.deepEqual(readdirSync(join(p.manifestPath, '..')).filter((n) => n.endsWith('.tmp')), [])
})

test('sdk: import の間に入口が配置先の外への link へ差し替えられたら、生成関数を返さずに拒否する', async () => {
  const p = fresh()
  // 入口自身が import の最中に、自分を配置先の外への link へ差し替える（検査から import までの間の差し替えの再現）
  const swap = [
    '',
    "import { rmSync as __rm, symlinkSync as __ln } from 'node:fs'",
    '{ const g = globalThis.__kurocoSwap; if (g) { globalThis.__kurocoSwap = undefined; __rm(g.entry); __ln(g.outside, g.entry) } }',
    '',
  ].join(NL)
  const a = asset('t23', '1.0.0', [A], { entries: (e) => e.map((x) => (x.path === A.file ? { ...x, data: String(x.data) + swap } : x)) })
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  const entry = registry(p).agents['agent-a']?.entry as string
  const outside = join(tmp('kuroco-sdk-out-'), 'other.mjs')
  writeFileSync(outside, 'export {}')
  const g = globalThis as { __kurocoSwap?: { entry: string; outside: string } | undefined }
  g.__kurocoSwap = { entry, outside }
  try {
    await rejects(() => kuroco.createAgent('agent-a', {}), 'entry_untrusted')
    // 差し替えは実際に起きた（import は走った）
    assert.equal(g.__kurocoSwap, undefined)
  } finally { g.__kurocoSwap = undefined }
  assert.equal(existsSync(outside), true)
})

test('sdk: 解放は自分が排他作成した lock（同じ inode）だけ。更新の間に同じ中身の別 file へ差し替えられた lock は消さない', async () => {
  const p = fresh()
  const a = asset('t24', '1.0.0', [A, B])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  const before = snap(p)
  const lock = `${p.manifestPath}.lock`
  const dir = tmp('kuroco-sdk-swap-')
  const script = join(dir, 'swap.mjs')
  const data = join(dir, 'before.json')
  writeFileSync(data, before)
  // 別プロセス: lock が現れたら、同じ中身（token）の別 file へ差し替えてから、台帳（FIFO）へ中身を流して更新を再開させる
  writeFileSync(script, [
    "import { readFileSync, rmSync, writeFileSync } from 'node:fs'",
    'const [lock, fifo, data] = process.argv.slice(2)',
    'let out = "swap-failed"',
    'try {',
    '  const until = Date.now() + 20000',
    '  let token = ""',
    '  while (token === "" && Date.now() < until) {',
    '    try { token = readFileSync(lock, "utf8") } catch { /* まだ無い */ }',
    '    if (token === "") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)',
    '  }',
    '  if (token !== "") { rmSync(lock); writeFileSync(lock, token); out = readFileSync(data, "utf8"); process.stdout.write(token) }',
    '} finally { writeFileSync(fifo, out) }',
  ].join(NL) + NL)
  // 台帳の path を FIFO にする: lock を取った後の読みが、別プロセスが書くまで止まる（lock を持ったまま止まった所有者の再現）
  rmSync(p.manifestPath)
  execFileSync('mkfifo', [p.manifestPath])
  const child = spawn(process.execPath, [script, lock, p.manifestPath, data], { stdio: ['ignore', 'pipe', 'pipe'] })
  let seen = ''
  let err = ''
  child.stdout.on('data', (d: Buffer) => { seen += d.toString('utf8') })
  child.stderr.on('data', (d: Buffer) => { err += d.toString('utf8') })
  const done = new Promise<number | null>((resolve) => { child.on('close', (code) => { resolve(code) }) })
  try {
    await kuroco.removeAgent('agent-b')
    assert.equal(await done, 0, err.slice(0, 600))
  } finally { child.kill() }
  // 差し替えは実際に起きた（別プロセスが読んだ token は、この更新の物）
  assert.equal(seen.split('.')[0], String(process.pid))
  assert.deepEqual(kuroco.listAgents(), ['agent-a'])
  // 中身が同じでも、自分が作った file ではないので消さない
  assert.equal(existsSync(lock), true, 'a lock replaced by another file must not be removed')
  assert.equal(readFileSync(lock, 'utf8'), seen)
  rmSync(lock)
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  assert.deepEqual(kuroco.listAgents(), ['agent-a', 'agent-b'])
  assert.equal(existsSync(lock), false)
}, { skip: process.platform === 'win32' ? 'no mkfifo on win32' : false })

test('sdk: 既定の取得許可は匿名で、渡された URL から決まる範囲だけを許す', async () => {
  const api = 'https://api.github.com/repos/o/r/releases/latest'
  const gh = anonymousAccess(new URL('https://github.com/o/r'))
  assert.deepEqual(await gh.resolve('https://github.com/o/r'), { allowed: true })
  assert.deepEqual(await gh.resolve(api), { allowed: false })
  gh.allow(api)
  assert.deepEqual(await gh.resolve(api), { allowed: true })
  assert.deepEqual(await gh.resolve('https://objects.githubusercontent.com/x'), { allowed: true })
  assert.deepEqual(await gh.resolve('https://release-assets.githubusercontent.com/x'), { allowed: true })
  assert.deepEqual(await gh.resolve('https://github.com/o/other'), { allowed: false })
  assert.deepEqual(await gh.resolve('https://example.com/x'), { allowed: false })
  // GitHub 以外の URL を直接渡した時は、その URL だけ。GitHub の asset 配信 host も許さない
  const direct = anonymousAccess(new URL('https://example.com/a.tar.gz'))
  assert.deepEqual(await direct.resolve('https://example.com/a.tar.gz'), { allowed: true })
  assert.deepEqual(await direct.resolve('https://example.com/b.tar.gz'), { allowed: false })
  assert.deepEqual(await direct.resolve('https://objects.githubusercontent.com/x'), { allowed: false })
})

test('sdk: configure を呼ばない時の配置先は、起動時の作業 dir の下の .kuroco', async () => {
  fresh()
  const cwd = tmp('kuroco-sdk-cwd-')
  const script = join(tmp('kuroco-sdk-child-'), 'child.mjs')
  writeFileSync(script, [
    `import { createIsolatedSdkForTest } from ${JSON.stringify(new URL('../src/sdk.js', import.meta.url).href)}`,
    'const { sdk: kuroco, setTestOverrides } = createIsolatedSdkForTest()',
    `const j = JSON.parse(process.env.KUROCO_CHILD)`,
    'setTestOverrides({ resolveSourceAccess: () => ({ allowed: true, ca: j.ca }) })',
    `await kuroco.loadAgent(j.url, { sha256: j.sha256 })`,
  ].join(NL) + NL)
  const ca: unknown = server.ca
  const caText = Array.isArray(ca) ? ca.map(String).join(NL) : String(ca)
  const a = asset('tcwd', '1.0.0', [A])
  const r = await new Promise<{ code: number | null; err: string }>((resolve) => {
    const child = spawn(process.execPath, [script], { cwd, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, KUROCO_CHILD: JSON.stringify({ ca: caText, url: a.url, sha256: a.sha256 }) } })
    let err = ''
    child.stderr.on('data', (b: Buffer) => { err += b.toString('utf8') })
    child.on('close', (code) => { resolve({ code, err }) })
  })
  assert.equal(r.code, 0, r.err.slice(0, 600))
  const reg = JSON.parse(readFileSync(join(cwd, '.kuroco', 'agents.json'), 'utf8')) as { agents: Record<string, unknown> }
  assert.deepEqual(Object.keys(reg.agents), ['agent-a'])
  assert.equal(existsSync(join(cwd, '.kuroco', 'agents')), true)
})

test('sdk: 公開入口の実行時 export は kuroco だけ。旧 API は入口に無く、kuroco はインスタンス化できない', async () => {
  assert.deepEqual(Object.keys(runtimeEntry).sort(), ['kuroco'])
  // @ts-expect-error 旧 API（createKuroco）は公開入口の型にも無い
  assert.equal(runtimeEntry.createKuroco, undefined)
  assert.throws(() => new (publicKuroco as unknown as new () => unknown)(), (e: unknown) => codeOf(e) === 'not_constructible')
  assert.equal(Object.isFrozen(publicKuroco), true)
  assert.equal(Object.isFrozen(publicKuroco.prototype), true)
})

test('sdk: 公開 singleton の取得許可は sdk.js の export からも替えられず、試験用 instance の差し替えは公開 singleton に効かない', async () => {
  fresh()
  assert.equal('setTestOverrides' in sdkModule, false)
  const a = asset('tiso', '1.0.0', [A])
  // 試験用 instance は fixture の CA を許可しているので登録できる
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  assert.deepEqual(kuroco.listAgents(), ['agent-a'])
  // 公開 singleton は既定の匿名取得のまま: 自己署名の fixture は CA が無いので取得に失敗し、何も登録しない
  const q = place()
  publicKuroco.configure(q.baseDir)
  let failed = false
  try { await publicKuroco.loadAgent(a.url, { sha256: a.sha256 }) } catch { failed = true }
  assert.equal(failed, true)
  assert.equal(snap(q), '(none)')
  assert.deepEqual(publicKuroco.listAgents(), [])
})

test('sdk: contextWindow は配布 manifest から agents の ModelInfo へ届く。省いた model には付かず、正の安全な整数でなければ invalid_manifest', async () => {
  fresh()
  const models = [{ key: 'Model A', value: 'model_a', contextWindow: 200000 }, { key: 'Model A (alias)', value: 'model_a' }]
  const a = asset('t25', '1.0.0', [A], { manifest: (m) => { (m.agents['agent-a'] as { models: unknown }).models = models } })
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  // 公開入口の型名は合意文書どおり ModelInfo
  const listed: readonly ModelInfo[] | undefined = kuroco.agents['agent-a']?.models
  assert.deepEqual(listed, models)
  const bads: unknown[] = [0, -1, 1.5, '200000', Number.MAX_SAFE_INTEGER + 1, null]
  for (const [i, bad] of bads.entries()) {
    fresh()
    const b = asset('t26x' + String(i), '1.0.0', [A], { manifest: (m) => { (m.agents['agent-a'] as { models: unknown }).models = [{ key: 'Model A', value: 'model_a', contextWindow: bad }, { key: 'Model A (alias)', value: 'model_a' }] } })
    await rejects(() => kuroco.loadAgent(b.url, { sha256: b.sha256 }), 'invalid_manifest')
  }
})

test('sdk: 9 種の message は種別を保って利用側へ届き、maxTurns は plugin へ渡る。不正な maxTurns は invalid_options', async () => {
  fresh()
  const a = asset('t27', '1.0.0', [A])
  await kuroco.loadAgent(a.url, { sha256: a.sha256 })
  const got = await drive('agent-a', { maxTurns: 3 }, 'kinds')
  assert.equal(got.length, MESSAGE_KINDS.length)
  assert.deepEqual(kinds(got).sort(), [...MESSAGE_KINDS].map(String).sort())
  const last = got[got.length - 1]
  assert.ok(last?.kind === 'result' && last.type === 'success')
  const tail = last as unknown as { finalText?: string; usage?: { contextWindow?: number } }
  assert.equal(tail.finalText, '3')
  assert.equal(tail.usage?.contextWindow, 200000)
  const seen = JSON.parse(texts(await drive('agent-a', { maxTurns: 7 }, 'options'))[0] as string) as { maxTurns?: number }
  assert.equal(seen.maxTurns, 7)
  const none = JSON.parse(texts(await drive('agent-a', {}, 'options'))[0] as string) as { maxTurns?: number }
  assert.equal('maxTurns' in none, false)
  for (const bad of [0, -1, 1.5, '3', Number.MAX_SAFE_INTEGER + 1] as unknown[]) {
    await rejects(async () => { const ag = await kuroco.createAgent('agent-a', { maxTurns: bad } as unknown as Options); ag['Model A']!() }, 'invalid_options')
  }
})

const failed = await runAll()
await server.close()
process.exit(failed > 0 ? 1 : 0)
