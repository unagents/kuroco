import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runAll, test, assert } from './harness.js'
import { FIXTURES, collect, listJson, loadPlugin, noopDeps, readJson } from './util.js'
import {
  CONTRACT_VERSION, FAILURE_CATEGORIES, KurocoError, RUN_STATES, assertContractVersion, canTransition, checkEventSequence,
  resolveSettings, validateAgentInstanceShape, validateAgentPluginShape, validateEvent, validateManifest, validatePackIndex,
  validateRunHandleShape, validateVersionList, pluginInfoFromManifest, type AgentInstance, type Validation, type PluginManifest,
  type HostDeps, type Kuroco, type ModelInfo, type PreparedInfo,
} from '../src/internal.js'

interface InvalidFixture { description: string; expect: string[]; input?: unknown; inputJson?: string }

function keys(v: Validation<unknown>): string[] {
  return v.ok ? [] : v.issues.map((i) => `${i.path}:${i.code}`)
}

const runtimeName = (globalThis as { Bun?: { version: string } }).Bun ? `bun ${(globalThis as unknown as { Bun: { version: string } }).Bun.version}` : `node ${process.versions.node}`
console.log(`runtime: ${runtimeName}`)

// ---- スキーマ: 正常系 ----
test('valid manifests / pack indexes / version list pass', () => {
  for (const v of ['1.0.0', '2.0.0']) {
    const idx = validatePackIndex(readJson(`packs/v${v}/index.json`))
    assert.ok(idx.ok, JSON.stringify(keys(idx)))
    if (!idx.ok) return
    for (const rel of Object.values(idx.value.plugins)) {
      const m = validateManifest(readJson(`packs/v${v}/${rel}`))
      assert.ok(m.ok, `${rel}: ${JSON.stringify(keys(m))}`)
      if (m.ok) {
        assert.equal(m.value.version, v)
        assert.doesNotThrow(() => assertContractVersion(m.value))
      }
    }
  }
  const vl = validateVersionList(readJson('version-list.json'))
  assert.ok(vl.ok, JSON.stringify(keys(vl)))
})

// ---- スキーマ: 異常系（fixture 駆動） ----
const validators: Array<[string, (i: unknown) => Validation<unknown>]> = [
  ['invalid/manifest', validateManifest],
  ['invalid/pack-index', validatePackIndex],
  ['invalid/version-list', validateVersionList],
  ['invalid/event', validateEvent],
]
for (const [dir, fn] of validators) {
  for (const f of listJson(dir)) {
    test(`reject ${f}`, () => {
      const fx = readJson(f) as InvalidFixture
      const input = fx.inputJson !== undefined ? JSON.parse(fx.inputJson) : fx.input
      const got = keys(fn(input))
      assert.ok(got.length > 0, `${fx.description}: expected rejection`)
      for (const e of fx.expect) assert.ok(got.includes(e), `${fx.description}: want ${e}, got ${JSON.stringify(got)}`)
    })
  }
}

test('contract version mismatch is a contract failure', () => {
  assert.throws(() => assertContractVersion({ pluginId: 'p', contractVersion: CONTRACT_VERSION + 1 }),
    (e: unknown) => e instanceof KurocoError && e.category === 'contract' && e.code === 'contract_version_mismatch')
})

test('failure categories cover the spec classification', () => {
  assert.deepEqual([...FAILURE_CATEGORIES].sort(), ['aborted', 'contract', 'fetch', 'integrity', 'load', 'run', 'start', 'unsupported'])
  const f = new KurocoError('integrity', 'sha256_mismatch', 'm').toFailure()
  assert.deepEqual(f, { category: 'integrity', code: 'sha256_mismatch', message: 'm' })
})

test('settings: defaults filled, undeclared/typed/required rejected', () => {
  const m = validateManifest(readJson('packs/v2.0.0/plugins/alpha/manifest.json'))
  assert.ok(m.ok); if (!m.ok) return
  const ok = resolveSettings(m.value.settings, { retries: 3 })
  assert.ok(ok.ok); if (ok.ok) assert.deepEqual(ok.value, { simulateUnavailable: false, greeting: 'hello', retries: 3 })
  assert.deepEqual(keys(resolveSettings(m.value.settings, { nope: 1 })), ['settings.nope:unknown_key'])
  assert.deepEqual(keys(resolveSettings(m.value.settings, { greeting: 1 })), ['settings.greeting:type'])
  assert.deepEqual(keys(resolveSettings({ k: { type: 'string', required: true } }, {})), ['settings.k:required'])
  assert.deepEqual(keys(resolveSettings({}, { constructor: 1 })), ['settings.constructor:unknown_key'])
  // 継承名の宣言済み設定は「未指定」として扱う（Object.prototype の値を拾わない）
  const inh = resolveSettings({ toString: { type: 'string' as const, default: 'd' } }, {})
  assert.ok(inh.ok); if (inh.ok) assert.equal(inh.value['toString'], 'd')
})

test('settings values: declared choices are enforced at validation and at resolve', () => {
  const raw = readJson('packs/v2.0.0/plugins/alpha/manifest.json') as { settings: Record<string, unknown> }
  raw.settings['greeting'] = { type: 'string', default: 'hello', values: ['hello', 'hi'] }
  raw.settings['retries'] = { type: 'number', values: [0, 1, 3] }
  const m = validateManifest(raw)
  assert.ok(m.ok, JSON.stringify(keys(m))); if (!m.ok) return
  assert.deepEqual(m.value.settings['greeting'], { type: 'string', default: 'hello', values: ['hello', 'hi'] })
  const ok = resolveSettings(m.value.settings, { greeting: 'hi', retries: 3 })
  assert.ok(ok.ok); if (ok.ok) assert.deepEqual(ok.value, { simulateUnavailable: false, greeting: 'hi', retries: 3 })
  // 未指定なら既定値（values の中にある事は manifest 検査で保証済み）
  const dflt = resolveSettings(m.value.settings, {})
  assert.ok(dflt.ok); if (dflt.ok) assert.deepEqual(dflt.value, { simulateUnavailable: false, greeting: 'hello' })
  assert.deepEqual(keys(resolveSettings(m.value.settings, { greeting: 'yo' })), ['settings.greeting:enum'])
  assert.deepEqual(keys(resolveSettings(m.value.settings, { retries: 2 })), ['settings.retries:enum'])
  assert.deepEqual(keys(resolveSettings(m.value.settings, { retries: '3' })), ['settings.retries:type'])
  // info の values は複製（書き換えても manifest は変わらない）
  const info = pluginInfoFromManifest(m.value)
  info.settings['greeting']?.values?.pop()
  assert.equal(m.value.settings['greeting']?.values?.length, 2)
})

test('models: exactly one default is required', () => {
  const withModels = (models: unknown[]) => {
    const raw = readJson('packs/v2.0.0/plugins/alpha/manifest.json') as { models: unknown[] }
    raw.models = models
    return validateManifest(raw)
  }
  assert.ok(withModels([{ id: 'a', displayName: 'A', default: true }, { id: 'b', displayName: 'B', default: false }]).ok)
  assert.deepEqual(keys(withModels([])), ['models:empty'])
  assert.deepEqual(keys(withModels([{ id: 'a', displayName: 'A' }])), ['models:default'])
  assert.deepEqual(keys(withModels([{ id: 'a', displayName: 'A', default: false }])), ['models:default'])
  assert.deepEqual(keys(withModels([{ id: 'a', displayName: 'A', default: true }, { id: 'b', displayName: 'B', default: true }])), ['models:default'])
})

test('target vocabulary: process.platform / process.arch values pass, others are rejected', () => {
  const withTarget = (t: unknown) => {
    const raw = readJson('packs/v2.0.0/plugins/alpha/manifest.json') as { targets: unknown[] }
    raw.targets = [t]
    return validateManifest(raw)
  }
  assert.ok(withTarget({ os: process.platform, cpu: process.arch }).ok, `${process.platform}/${process.arch}`)
  assert.ok(withTarget({ os: 'freebsd', cpu: 'riscv64', libc: 'musl', runtime: 'bun' }).ok)
  assert.ok(withTarget({ os: 'win32', cpu: 'ia32' }).ok)
  assert.deepEqual(keys(withTarget({ os: 'windows', cpu: 'x64' })), ['targets[0].os:enum'])
  assert.deepEqual(keys(withTarget({ os: 'linux', cpu: 'x86_64' })), ['targets[0].cpu:enum'])
  assert.deepEqual(keys(withTarget({ os: 'linux', cpu: 'x64', libc: 'uclibc' })), ['targets[0].libc:enum'])
  assert.deepEqual(keys(withTarget({ os: 'linux', cpu: 'x64', runtime: 'deno' })), ['targets[0].runtime:enum'])
})

// ---- イベント列の適合性 ----
for (const f of listJson('event-sequences')) {
  test(`event sequence ${f}`, () => {
    const fx = readJson(f) as { requestId: string; events: unknown[]; expect: string[] }
    const codes = checkEventSequence(fx.events, fx.requestId).map((v) => v.code)
    assert.deepEqual(codes, fx.expect)
  })
}

test('lifecycle transitions: starting→running→terminal→closed only', () => {
  assert.deepEqual([...RUN_STATES], ['starting', 'running', 'terminal', 'closed'])
  assert.ok(canTransition('starting', 'running'))
  assert.ok(canTransition('starting', 'terminal')) // 開始失敗
  assert.ok(canTransition('running', 'terminal'))
  assert.ok(canTransition('terminal', 'closed'))
  assert.ok(!canTransition('closed', 'running'))
  assert.ok(!canTransition('terminal', 'running'))
  assert.ok(!canTransition('running', 'closed'))
})

// ---- 合成アダプタ（2版） ----
const start = (inst: AgentInstance, requestId: string, input: unknown, signal?: AbortSignal) =>
  inst.start({ requestId, mode: 'chat', modelId: 'syn-small', input }, signal)

test('adapter copies differ only by id/version constants', () => {
  const norm = (p: string) => readFileSync(join(FIXTURES, p), 'utf8').replace(/^const ADAPTER_(ID|VERSION) = .*$/gm, '')
  const base = norm('packs/v1.0.0/plugins/alpha/index.mjs')
  for (const p of ['packs/v2.0.0/plugins/alpha/index.mjs', 'packs/v2.0.0/plugins/beta/index.mjs']) assert.equal(norm(p), base)
})

test('two versions load side by side and keep their identity', async () => {
  const a1 = await loadPlugin('1.0.0', 'alpha')
  const a2 = await loadPlugin('2.0.0', 'alpha')
  assert.notEqual(a1, a2)
  for (const p of [a1, a2]) assert.ok(validateAgentPluginShape(p).ok)
  const out = async (p: typeof a1) => {
    const inst = p.create(noopDeps)
    assert.ok(validateAgentInstanceShape(inst).ok)
    const h = await start(inst, 'r', { scenario: 'ok' })
    assert.ok(validateRunHandleShape(h).ok)
    return collect(h)
  }
  const c1 = await out(a1), c2 = await out(a2)
  assert.match((c1.events[0] as { text: string }).text, /synthetic-alpha@1\.0\.0/)
  assert.match((c2.events[0] as { text: string }).text, /synthetic-alpha@2\.0\.0/)
  assert.deepEqual(checkEventSequence(c1.events, 'r'), [])
  assert.deepEqual(checkEventSequence(c2.events, 'r'), [])
})

test('probe reports runtime availability separately from manifest', async () => {
  const inst = (await loadPlugin('2.0.0', 'alpha')).create(noopDeps)
  assert.deepEqual(await inst.probe({}), { available: true })
  assert.deepEqual(await inst.probe({ settings: { simulateUnavailable: true } }), { available: false, reason: 'synthetic-unavailable' })
})

test('create/import do not start anything; log is the only side effect', async () => {
  const logs: string[] = []
  const deps: HostDeps = { log: (e) => { logs.push(e.message) } }
  ;(await loadPlugin('1.0.0', 'alpha')).create(deps)
  assert.equal(logs.length, 1)
})

const scenarioInst = async () => (await loadPlugin('2.0.0', 'alpha')).create(noopDeps)

test('scenario missing-terminal is flagged', async () => {
  const c = await collect(await start(await scenarioInst(), 'r', { scenario: 'missing-terminal' }))
  assert.equal(c.error, undefined)
  assert.deepEqual(checkEventSequence(c.events, 'r').map((v) => v.code), ['missing_terminal'])
})

test('scenario duplicate-terminal is flagged', async () => {
  const c = await collect(await start(await scenarioInst(), 'r', { scenario: 'duplicate-terminal' }))
  assert.deepEqual(checkEventSequence(c.events, 'r').map((v) => v.code), ['duplicate_terminal', 'event_after_terminal'])
})

test('scenario invalid-event is flagged', async () => {
  const c = await collect(await start(await scenarioInst(), 'r', { scenario: 'invalid-event' }))
  assert.deepEqual(checkEventSequence(c.events, 'r').map((v) => v.code), ['invalid_event', 'missing_terminal'])
})

test('scenario throw-midway: events before the throw survive, error surfaces', async () => {
  const c = await collect(await start(await scenarioInst(), 'r', { scenario: 'throw-midway' }))
  assert.equal(c.events.length, 1)
  assert.ok(c.error instanceof Error && /midway/.test(c.error.message))
})

test('scenario start-throw rejects start()', async () => {
  await assert.rejects(start(await scenarioInst(), 'r', { scenario: 'start-throw' }), /synthetic start failure/)
})

test('interrupt ends a waiting run with cancelled terminal; repeated interrupt/close are idempotent', async () => {
  const h = await start(await scenarioInst(), 'r', { scenario: 'wait' })
  const done = collect(h)
  await h.interrupt(); await h.interrupt()
  await h.close(); await h.close()
  const c = await done
  assert.equal((c.events.at(-1) as { status: string }).status, 'cancelled')
  assert.deepEqual(checkEventSequence(c.events, 'r'), [])
})

test('AbortSignal cancels a waiting run', async () => {
  const ac = new AbortController()
  const h = await start(await scenarioInst(), 'r', { scenario: 'wait' }, ac.signal)
  const done = collect(h)
  ac.abort()
  const c = await done
  assert.equal((c.events.at(-1) as { status: string }).status, 'cancelled')
})

test('close alone releases a waiting run', async () => {
  const h = await start(await scenarioInst(), 'r', { scenario: 'wait' })
  const done = collect(h)
  await h.close()
  assert.equal((((await done).events.at(-1)) as { status: string }).status, 'cancelled')
})

test('send exists only on modes/scenarios that support it', async () => {
  const inst = await scenarioInst()
  assert.equal(typeof (await start(inst, 'r', { scenario: 'echo', text: 'x' })).send, 'function')
  assert.equal((await start(inst, 'r', { scenario: 'ok' })).send, undefined)
})

test('same module, concurrent runs keep output/cancel/approval isolated', async () => {
  const plugin = await loadPlugin('2.0.0', 'alpha')
  const decisions: Record<string, boolean> = { 'a-a1': true, 'b-a1': false }
  const deps: HostDeps = {
    log: () => {},
    requestApproval: async (req) => { await new Promise((r) => setTimeout(r, req.requestId === 'a' ? 10 : 1)); return { approved: decisions[req.approvalId] ?? false } },
  }
  const inst = plugin.create(deps)
  const [ra, rb, rc, rw] = await Promise.all([
    start(inst, 'a', { scenario: 'approval' }), start(inst, 'b', { scenario: 'approval' }),
    start(inst, 'c', { scenario: 'echo', text: 'only-c' }), start(inst, 'w', { scenario: 'wait' }),
  ])
  const wDone = collect(rw)
  const [ca, cb, cc] = await Promise.all([collect(ra), collect(rb), collect(rc)])
  const text = (c: { events: unknown[] }) => c.events.filter((e) => (e as { type: string }).type === 'output').map((e) => (e as { text: string }).text)
  assert.deepEqual(text(ca), ['approved'])
  assert.deepEqual(text(cb), ['denied'])
  assert.deepEqual(text(cc), ['only-c'])
  assert.deepEqual(checkEventSequence(ca.events, 'a'), [])
  assert.deepEqual(checkEventSequence(cb.events, 'b'), [])
  // w は他の run の完了に影響されず待ち続け、自分の interrupt でだけ終わる
  const settled = await Promise.race([wDone.then(() => 'done'), new Promise((r) => setTimeout(() => r('pending'), 20))])
  assert.equal(settled, 'pending')
  await rw.interrupt()
  assert.equal((((await wDone).events.at(-1)) as { status: string }).status, 'cancelled')
})

test('manifest model ids are what the adapter accepts (v2 adds a model)', () => {
  const m1 = validateManifest(readJson('packs/v1.0.0/plugins/alpha/manifest.json'))
  const m2 = validateManifest(readJson('packs/v2.0.0/plugins/alpha/manifest.json'))
  assert.ok(m1.ok && m2.ok); if (!m1.ok || !m2.ok) return
  const ids = (m: PluginManifest) => m.models.map((x) => x.id)
  assert.deepEqual(ids(m1.value), ['syn-small'])
  assert.deepEqual(ids(m2.value), ['syn-small', 'syn-large'])
})

test('host info: derived from manifest, serializable, no load-only fields', () => {
  const m = validateManifest(readJson('packs/v2.0.0/plugins/alpha/manifest.json'))
  assert.ok(m.ok); if (!m.ok) return
  const info = pluginInfoFromManifest(m.value)
  assert.deepEqual(Object.keys(info).sort(), ['capabilities', 'contractVersion', 'models', 'pluginId', 'settings', 'targets', 'version'])
  assert.deepEqual(JSON.parse(JSON.stringify(info)), info)
  const models: ModelInfo[] = info.models
  assert.deepEqual(models, [{ id: 'syn-small', displayName: 'Synthetic Small', default: true }, { id: 'syn-large', displayName: 'Synthetic Large' }])
  // 複製であること（info を書き換えても manifest は変わらない）
  info.models.pop(); info.capabilities.modes.pop()
  assert.equal(m.value.models.length, 2)
  assert.equal(m.value.capabilities.modes.length, 2)
  // 型の形（コンパイル時の確認。実行しない）
  const _shape = async (k: Kuroco): Promise<[PreparedInfo, ModelInfo[]]> => {
    const p = await k.preparePlugin({ source: { versionListUrl: 'https://dist.example.invalid/v.json' }, version: '2.0.0', target: { os: 'linux', cpu: 'x64' } })
    return [p.info, k.listModels(p.ref, 'synthetic-alpha')]
  }
  void _shape
})

const failed = await runAll()
process.exit(failed === 0 ? 0 : 1)
