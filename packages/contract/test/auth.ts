import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  AUTH_ERRORS, AUTH_EXPORT_NAME, authError, bindModel, defineAuth, defineModel, isAuthExport, validateAssetManifest, validateAuthInput,
  validateAuthInteractionRequest, validateAuthInteractionResponse, validateAuthSchema, validateAuthStatus,
  type AuthContext, type AuthExport, type AuthInteractionKind, type AuthInteractionRequest, type AuthInteractionResponse, type AuthSchema,
  type AuthSecret, type AuthStatus, type AuthStore, type Model, type Validation,
} from '../src/internal.js'
import * as pub from '../src/index.js'
import { assert, runAll, test } from './harness.js'
import { readJson } from './util.js'

// 認証の契約（#23）の試験。値はすべて合成で、実秘密・実 API・実アカウントを使わない。
// 試行管理・保護 store・MCP App adapter の実装は runtime（#24）。ここの drive は、契約が Plugin へ渡す物を最小限に再現するだけ。

interface Invalid { description: string; expect: string[]; input: unknown; request?: unknown }
const keys = (v: Validation<unknown>): string[] => (v.ok ? [] : v.issues.map((i) => `${i.path}:${i.code}`))
function expectRejected(fx: Invalid, v: Validation<unknown>): void {
  const got = keys(v)
  assert.ok(got.length > 0, `${fx.description}: expected rejection`)
  for (const e of fx.expect) assert.ok(got.includes(e), `${fx.description}: want ${e}, got ${JSON.stringify(got)}`)
}
const codeOf = (e: unknown): string => (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'KurocoError' ? String((e as { code?: unknown }).code) : `not a KurocoError: ${String(e)}`)
async function rejects(run: () => unknown, code: string): Promise<void> {
  let err: unknown
  let threw = false
  try { await run() } catch (e) { err = e; threw = true }
  assert.ok(threw, `expected ${code}, but nothing was thrown`)
  assert.equal(codeOf(err), code)
}

const schemaFx = readJson('auth/schema.json') as { valid: unknown[]; invalid: Invalid[] }
const statusFx = readJson('auth/status.json') as { valid: unknown[]; invalid: Invalid[] }
const inputFx = readJson('auth/input.json') as { valid: unknown[]; invalid: Invalid[] }
const interFx = readJson('auth/interaction.json') as {
  requests: { valid: unknown[]; invalid: Invalid[] }
  responses: { valid: Array<{ request: unknown; input: unknown }>; invalid: Invalid[] }
}
const SCHEMA = schemaFx.valid[0] as AuthSchema

test('auth schema: valid declarations pass', () => {
  for (const s of schemaFx.valid) { const v = validateAuthSchema(s); assert.ok(v.ok, JSON.stringify(keys(v))); if (v.ok) assert.deepEqual(v.value, s) }
})
for (const fx of schemaFx.invalid) test(`auth schema: reject ${fx.description}`, () => { expectRejected(fx, validateAuthSchema(fx.input)) })

test('auth status: valid states pass', () => {
  for (const s of statusFx.valid) { const v = validateAuthStatus(s); assert.ok(v.ok, `${JSON.stringify(s)}: ${JSON.stringify(keys(v))}`) }
})
for (const fx of statusFx.invalid) test(`auth status: reject ${fx.description}`, () => { expectRejected(fx, validateAuthStatus(fx.input)) })

test('auth input: valid inputs pass and are copied', () => {
  for (const s of inputFx.valid) {
    const v = validateAuthInput(SCHEMA, s)
    assert.ok(v.ok, `${JSON.stringify(s)}: ${JSON.stringify(keys(v))}`)
    if (v.ok) { assert.notEqual(v.value, s); assert.equal(v.value.method, (s as { method: string }).method) }
  }
  // 空文字の任意の欄は、無い物として落とす
  const v = validateAuthInput(SCHEMA, { method: 'api-key', values: { apiKey: 'synthetic-key', endpoint: '' } })
  assert.ok(v.ok)
  if (v.ok) assert.deepEqual(Object.keys(v.value.values ?? {}), ['apiKey'])
})
for (const fx of inputFx.invalid) test(`auth input: reject ${fx.description}`, () => { expectRejected(fx, validateAuthInput(SCHEMA, fx.input)) })

test('auth input: no method is accepted without a declaration or with no methods', () => {
  assert.deepEqual(keys(validateAuthInput(null, { method: 'api-key', values: {} })), ['method:unknown_method'])
  assert.deepEqual(keys(validateAuthInput({ methods: [] }, { method: 'browser' })), ['method:unknown_method'])
})

test('auth input: issues never carry the submitted values', () => {
  const secret = 'synthetic-secret-value-5f1c'
  const v = validateAuthInput(SCHEMA, { method: 'api-key', values: { apiKey: 12345, retries: secret, extra: secret } })
  assert.ok(!v.ok)
  assert.ok(!JSON.stringify(v).includes(secret))
  const r = validateAuthInteractionResponse({ kind: 'code' }, { kind: 'code', code: secret, state: secret })
  assert.ok(!r.ok)
  assert.ok(!JSON.stringify(r).includes(secret))
})

test('auth interaction: valid requests and responses pass', () => {
  for (const s of interFx.requests.valid) { const v = validateAuthInteractionRequest(s); assert.ok(v.ok, `${JSON.stringify(s)}: ${JSON.stringify(keys(v))}`) }
  for (const s of interFx.responses.valid) {
    const req = validateAuthInteractionRequest(s.request)
    assert.ok(req.ok)
    if (!req.ok) continue
    const v = validateAuthInteractionResponse(req.value, s.input)
    assert.ok(v.ok, `${JSON.stringify(s.input)}: ${JSON.stringify(keys(v))}`)
  }
})
for (const fx of interFx.requests.invalid) test(`auth interaction request: reject ${fx.description}`, () => { expectRejected(fx, validateAuthInteractionRequest(fx.input)) })
for (const fx of interFx.responses.invalid) {
  test(`auth interaction response: reject ${fx.description}`, () => {
    const req = validateAuthInteractionRequest(fx.request)
    assert.ok(req.ok)
    if (req.ok) expectRejected(fx, validateAuthInteractionResponse(req.value, fx.input))
  })
}

// ---- 配布 manifest ----
const agent = (extra: Record<string, unknown>, key = 'Model A'): unknown => ({
  version: '1.0.0', agents: { a: { entry: './a.mjs', models: [{ key, value: 'model-a' }], defaultModel: key, ...extra } },
})
test('asset manifest: auth is optional and kept when declared', () => {
  const none = validateAssetManifest(agent({}))
  assert.ok(none.ok)
  if (none.ok) assert.ok(!('auth' in (none.value.agents['a'] as object)), 'a manifest without auth stays as before')
  const withAuth = validateAssetManifest(agent({ auth: SCHEMA }))
  assert.ok(withAuth.ok, JSON.stringify(keys(withAuth)))
  if (withAuth.ok) assert.deepEqual(withAuth.value.agents['a']?.auth, SCHEMA)
  const notRequired = validateAssetManifest(agent({ auth: { methods: [] } }))
  assert.ok(notRequired.ok)
  if (notRequired.ok) assert.deepEqual(notRequired.value.agents['a']?.auth, { methods: [] })
})
test('asset manifest: invalid auth declarations are rejected with their path', () => {
  const url = validateAssetManifest(agent({ auth: { methods: [{ type: 'oauth', id: 'b', label: 'B', authorizationUrl: 'https://auth.example.invalid/' }] } }))
  assert.ok(keys(url).includes('agents.a.auth.methods[0].authorizationUrl:unknown_key'), JSON.stringify(keys(url)))
  assert.ok(keys(validateAssetManifest(agent({ auth: null }))).includes('agents.a.auth:type'))
  const conflict = validateAssetManifest(agent({ auth: { methods: [] } }, AUTH_EXPORT_NAME))
  assert.ok(keys(conflict).includes('agents.a.auth:export_conflict'), JSON.stringify(keys(conflict)))
  // auth を宣言しない既存の manifest は、auth という名前のモデル key を今までどおり使える
  assert.ok(validateAssetManifest(agent({}, AUTH_EXPORT_NAME)).ok)
})

// ---- defineAuth ----
test('defineAuth: brands the export and rejects non-implementations', async () => {
  const exp = defineAuth({ status: async () => ({ state: 'unconfigured' }), authenticate: async () => ({ state: 'unconfigured' }) })
  assert.ok(isAuthExport(exp))
  assert.ok(Object.isFrozen(exp))
  assert.ok(!isAuthExport({ status: async () => ({ state: 'unconfigured' }), authenticate: async () => ({ state: 'unconfigured' }), credential: async () => null }), 'a look-alike object is not an auth export')
  for (const bad of [null, undefined, 1, {}, { status: () => {} }, { authenticate: () => {} }]) {
    await rejects(() => defineAuth(bad as never), 'auth_export_invalid')
  }
  assert.equal(typeof pub.defineAuth, 'function')
  assert.ok(!('isAuthExport' in pub), 'isAuthExport is internal')
})

test('defineAuth: a status that breaks the contract never reaches the caller', async () => {
  const leaky = defineAuth({
    status: async () => ({ state: 'authenticated', token: 'synthetic-token' }) as unknown as AuthStatus,
    authenticate: async () => { throw new Error('boom') },
  })
  let err: unknown
  try { await leaky.status({ agent: 'a', store: { get: async () => null } }) } catch (e) { err = e }
  assert.equal(codeOf(err), 'auth_status_invalid')
  assert.ok(!String((err as Error).message).includes('synthetic-token'))
  // 同期で throw する実装も Promise の拒否になる
  const sync = defineAuth({ status: (() => { throw new Error('sync') }) as never, authenticate: async () => ({ state: 'unconfigured' }) })
  await assert.rejects(sync.status({ agent: 'a', store: { get: async () => null } }), /sync/)
})

test('credential: bound per model instance, with no shared state on the export', async () => {
  const seen: Array<AuthSecret | null> = []
  const model = defineModel(() => ({
    async query(_input, context) { seen.push(await context.credential()) },
    async abort() { /* nothing to stop */ },
  }))
  const run = async (m: Model): Promise<void> => {
    const it = m.query({ prompt: 'x' })[Symbol.asyncIterator]()
    while ((await it.next()).done !== true) { /* no output */ }
  }
  // 同じ export（同じ入口を共有する複数 agent に相当）から作った instance は、それぞれ自分の束縛だけを読む。後からの束縛で差し替わらない
  const a = bindModel(model, {}, { credential: async () => ({ apiKey: 'synthetic-key-a' }) })
  const b = bindModel(model, {}, { credential: async () => ({ apiKey: 'synthetic-key-b' }) })
  await run(b)
  await run(a)
  await run(b)
  assert.deepEqual(seen, [{ apiKey: 'synthetic-key-b' }, { apiKey: 'synthetic-key-a' }, { apiKey: 'synthetic-key-b' }])
  // 束縛の無い生成は読めない（他の instance の束縛へ代替しない）
  await rejects(() => run(model({})), 'auth_store_unavailable')
  assert.equal(seen.length, 3)
  const exp = defineAuth({ status: async () => ({ state: 'unconfigured' }), authenticate: async () => ({ state: 'unconfigured' }) })
  assert.ok(!('credential' in exp), 'the auth export holds no store reader')
  assert.throws(() => bindModel((() => ({})) as never, {}, { credential: async () => null }), (e) => codeOf(e) === 'invalid_export')
  assert.ok(!('bindModel' in pub), 'bindModel is internal')
})

test('auth errors map to the existing failure categories', () => {
  for (const [code, category] of Object.entries(AUTH_ERRORS)) {
    const e = authError(code as keyof typeof AUTH_ERRORS, 'm')
    assert.equal(e.code, code)
    assert.equal(e.category, category)
  }
  assert.equal(authError('auth_cancelled', 'm').category, 'aborted')
})

// ---- 合成 Plugin: TS / SDK 型と CLI spawn 型を、同じ契約で動かす ----
function memoryStore(): AuthStore & { peek(): AuthSecret | null } {
  let cur: AuthSecret | null = null
  return { get: async () => cur, set: async (s) => { cur = s }, clear: async () => { cur = null }, peek: () => cur }
}

interface Host { supports: AuthInteractionKind[]; respond(req: AuthInteractionRequest): Promise<AuthInteractionResponse>; seen: AuthInteractionRequest[] }
function host(supports: AuthInteractionKind[], respond: (req: AuthInteractionRequest) => AuthInteractionResponse | Promise<AuthInteractionResponse>): Host {
  return { supports, seen: [], respond: async (r) => respond(r) }
}

/** 契約が Plugin へ渡す AuthContext を最小限に再現する（入力の検査、対話の検査、取消）。 */
async function drive(exp: AuthExport, schema: AuthSchema, store: AuthStore, input: unknown, h?: Host, abort?: AbortController): Promise<AuthStatus> {
  const checked = validateAuthInput(schema, input)
  if (!checked.ok) throw authError('auth_input_invalid', keys(checked).join(', '))
  const ac = abort ?? new AbortController()
  const ctx: AuthContext = {
    attemptId: randomUUID(), agent: 'synthetic', signal: ac.signal, expiresAt: Date.now() + 30_000, supports: h?.supports ?? [], store,
    interact: async (req) => {
      const r = validateAuthInteractionRequest(req)
      if (!r.ok) throw authError('auth_interaction_invalid', keys(r).join(', '))
      if (h === undefined || !h.supports.includes(r.value.kind)) throw authError('auth_interaction_unsupported', `the host does not support ${r.value.kind}`)
      h.seen.push(r.value)
      const res = await new Promise<AuthInteractionResponse>((resolve, reject) => {
        ac.signal.addEventListener('abort', () => { reject(authError('auth_cancelled', 'the attempt was cancelled')) }, { once: true })
        h.respond(r.value).then(resolve, reject)
      })
      const v = validateAuthInteractionResponse(r.value, res)
      if (!v.ok) throw authError('auth_interaction_invalid', keys(v).join(', '))
      return v.value
    },
  }
  return exp.authenticate(checked.value, ctx)
}

/** TS / SDK 型: process を起こさず、実装の中で直接検証する。 */
const tsForm = defineAuth({
  async status({ store }) {
    return (await store.get()) === null ? { state: 'unconfigured' } : { state: 'authenticated', method: 'api-key' }
  },
  async authenticate(input, ctx) {
    const key = input.values?.['apiKey']
    if (typeof key !== 'string' || !key.startsWith('synthetic-')) return { state: 'invalid', method: 'api-key', detail: 'the key was rejected' }
    await ctx.store.set({ apiKey: key })
    return { state: 'authenticated', method: 'api-key' }
  },
})

/** 合成の CLI。device code を 1 行で出し、stdin の 1 行を待ってから token を 1 行で出す。 */
const FAKE_CLI = [
  "process.stdout.write(JSON.stringify({userCode:'SYN-1234',verificationUri:'https://device.example.invalid/activate'})+'\\n')",
  "process.stdin.once('data',()=>{process.stdout.write(JSON.stringify({token:'synthetic-device-token'})+'\\n');process.exit(0)})",
].join(';')
const spawned: ChildProcessWithoutNullStreams[] = []
function nextLine(child: ChildProcessWithoutNullStreams): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = ''
    const onData = (d: Buffer): void => {
      buf += d.toString('utf8')
      const i = buf.indexOf('\n')
      if (i >= 0) { child.stdout.off('data', onData); resolve(buf.slice(0, i)) }
    }
    child.stdout.on('data', onData)
    child.once('exit', () => { reject(new Error('the cli exited')) })
    child.once('error', reject)
  })
}

/** CLI spawn 型: process の起動・入力・停止を Plugin が持つ。 */
const cliDevice = defineAuth({
  async status({ store }) {
    return (await store.get()) === null ? { state: 'unconfigured' } : { state: 'authenticated', method: 'device' }
  },
  async authenticate(_input, ctx) {
    const child = spawn(process.execPath, ['-e', FAKE_CLI], { stdio: ['pipe', 'pipe', 'pipe'] })
    spawned.push(child)
    const stop = (): void => { child.kill() }
    ctx.signal.addEventListener('abort', stop, { once: true })
    try {
      const first = JSON.parse(await nextLine(child)) as { userCode: string; verificationUri: string }
      const res = await ctx.interact({ kind: 'deviceCode', userCode: first.userCode, verificationUri: first.verificationUri })
      if (res.kind !== 'deviceCode' || !res.shown) throw authError('auth_interaction_unsupported', 'the device code was not shown')
      const second = nextLine(child)
      child.stdin.write('continue\n')
      const { token } = JSON.parse(await second) as { token: string }
      await ctx.store.set({ token })
      return { state: 'authenticated', method: 'device' }
    } catch (e) {
      if (ctx.signal.aborted) throw authError('auth_cancelled', 'the attempt was cancelled')
      throw e
    } finally {
      ctx.signal.removeEventListener('abort', stop)
      child.kill()
    }
  },
})

test('TS type plugin: unconfigured -> invalid -> authenticated, and the secret stays in the store', async () => {
  const store = memoryStore()
  assert.deepEqual(await tsForm.status({ agent: 'synthetic', store }), { state: 'unconfigured' })
  const bad = await drive(tsForm, SCHEMA, store, { method: 'api-key', values: { apiKey: 'wrong-key' } })
  assert.deepEqual(bad, { state: 'invalid', method: 'api-key', detail: 'the key was rejected' })
  assert.equal(store.peek(), null)
  const ok = await drive(tsForm, SCHEMA, store, { method: 'api-key', values: { apiKey: 'synthetic-key-91ab' } })
  assert.deepEqual(ok, { state: 'authenticated', method: 'api-key' })
  assert.ok(!JSON.stringify(ok).includes('synthetic-key-91ab'))
  assert.deepEqual(store.peek(), { apiKey: 'synthetic-key-91ab' })
  assert.deepEqual(await tsForm.status({ agent: 'synthetic', store }), { state: 'authenticated', method: 'api-key' })
  await rejects(() => drive(tsForm, SCHEMA, store, { method: 'api-key', values: {} }), 'auth_input_invalid')
  await rejects(() => drive(tsForm, SCHEMA, store, { method: 'password' }), 'auth_input_invalid')
})

test('CLI spawn type plugin: completes through the same contract with a device code interaction', async () => {
  const store = memoryStore()
  const h = host(['deviceCode'], () => ({ kind: 'deviceCode', shown: true }))
  const ok = await drive(cliDevice, SCHEMA, store, { method: 'device' }, h)
  assert.deepEqual(ok, { state: 'authenticated', method: 'device' })
  assert.deepEqual(h.seen, [{ kind: 'deviceCode', userCode: 'SYN-1234', verificationUri: 'https://device.example.invalid/activate' }])
  assert.ok(!JSON.stringify(ok).includes('synthetic-device-token'))
  assert.deepEqual(store.peek(), { token: 'synthetic-device-token' })
})

test('CLI spawn type plugin: a host without the interaction is an explicit failure, and nothing is stored', async () => {
  const store = memoryStore()
  await rejects(() => drive(cliDevice, SCHEMA, store, { method: 'device' }), 'auth_interaction_unsupported')
  await rejects(() => drive(cliDevice, SCHEMA, store, { method: 'device' }, host(['openLink'], () => ({ kind: 'openLink', opened: true }))), 'auth_interaction_unsupported')
  await rejects(() => drive(cliDevice, SCHEMA, store, { method: 'device' }, host(['deviceCode'], () => ({ kind: 'deviceCode', shown: false }))), 'auth_interaction_unsupported')
  assert.equal(store.peek(), null)
})

test('CLI spawn type plugin: a mis-delivered response is rejected', async () => {
  const store = memoryStore()
  await rejects(() => drive(cliDevice, SCHEMA, store, { method: 'device' }, host(['deviceCode'], () => ({ kind: 'code', code: 'synthetic-code' }))), 'auth_interaction_invalid')
  assert.equal(store.peek(), null)
})

test('CLI spawn type plugin: cancel ends the attempt once, stops the process, and stores nothing', async () => {
  const store = memoryStore()
  const ac = new AbortController()
  const h = host(['deviceCode'], () => new Promise<AuthInteractionResponse>(() => { setTimeout(() => { ac.abort() }, 20) }))
  const before = spawned.length
  await rejects(() => drive(cliDevice, SCHEMA, store, { method: 'device' }, h, ac), 'auth_cancelled')
  assert.equal(store.peek(), null)
  const child = spawned[before]
  assert.ok(child !== undefined)
  if (child !== undefined && child.exitCode === null && child.signalCode === null) await new Promise<void>((r) => { child.once('exit', () => { r() }) })
  assert.ok(child?.killed === true || child?.exitCode !== null)
})

const failed = await runAll()
for (const c of spawned) c.kill()
if (failed > 0) process.exit(1)
