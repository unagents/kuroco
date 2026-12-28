import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  validateMessage,
  type AgentAuthHandle, type AuthInteraction, type AuthInteractionKind, type AuthInteractionRequest, type AuthInteractionResponse, type AuthSchema, type Message,
} from '@kuroco/contract'
import { AUTH_APP_MIME_TYPE, AUTH_APP_RESOURCE_URI, AUTH_APP_TOOLS, createAuthMcpApp, type McpToolResult } from '../src/mcp-app.js'
import { createIsolatedSdkForTest } from '../src/sdk.js'
import { runAll, test } from './harness.js'
import { makeTar, startServer } from './util.js'

// 認証の runtime（#24）の試験。Plugin・秘密・URL はすべて合成で、外部へは通信しない
const { sdk: kuroco, setTestOverrides } = createIsolatedSdkForTest()

const runtimeName = (globalThis as { Bun?: { version: string } }).Bun ? 'bun' : `node ${process.versions.node}`
console.log(`runtime: ${runtimeName} (auth)`)

const NL = String.fromCharCode(10)
const server = await startServer()
const CONTRACT_URL = new URL('../../../contract/dist/src/index.js', import.meta.url).href
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex')
const seen = (): string[] => ((globalThis as { __kurocoAuthSeen?: string[] }).__kurocoAuthSeen ??= [])
const loads = (): string[] => ((globalThis as { __kurocoAuthLoads?: string[] }).__kurocoAuthLoads ??= [])
const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms) })
const temps: string[] = []
function tmp(prefix: string): string { const d = mkdtempSync(join(tmpdir(), prefix)); temps.push(d); return d }
process.on('exit', () => { for (const d of temps) { try { rmSync(d, { recursive: true, force: true }) } catch { /* 残す */ } } })

const codeOf = (e: unknown): string => (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'KurocoError' ? String((e as { code?: unknown }).code) : `not a KurocoError: ${String(e)}`)
async function rejects(run: () => unknown, code: string): Promise<unknown> {
  let err: unknown
  let threw = false
  try { await run() } catch (e) { err = e; threw = true }
  assert.ok(threw, `expected ${code}, but nothing was thrown`)
  assert.equal(codeOf(err), code)
  return err
}

const SCHEMA: AuthSchema = {
  methods: [
    { type: 'form', id: 'api-key', label: 'API key', fields: [{ key: 'apiKey', label: 'API key', type: 'string', required: true, secret: true }] },
    { type: 'oauth', id: 'browser', label: 'Sign in with browser' },
    { type: 'deviceCode', id: 'device', label: 'Sign in with a device code' },
  ],
}

/** 合成の Plugin。form / oauth / deviceCode を 1 つの auth export で扱い、model は束縛された保護 store の中身をそのまま返す。 */
function pluginSource(tag: string, withAuth: boolean): string {
  const lines = [
    `import { defineModel, defineAuth } from '${CONTRACT_URL}'`,
    `const TAG = '${tag}'`,
    ';(globalThis.__kurocoAuthLoads ??= []).push(TAG)',
    'const seen = (globalThis.__kurocoAuthSeen ??= [])',
    'export const main = defineModel((options) => ({',
    '  async query({ prompt }, context) {',
    "    const out = context.messages('session-' + TAG)",
    '    let cred',
    '    try { cred = await context.credential() } catch (e) { cred = { error: String(e && e.code) } }',
    "    await out.status({ state: 'running', model: 'main-model' })",
    "    await out.assistant_block({ messageId: 'm1', index: 0, block: 'text', text: JSON.stringify(cred) })",
    "    await out.result({ type: 'success', finalText: 'done' })",
    '  },',
    '  async abort() {},',
    '}))',
  ]
  if (withAuth) {
    lines.push(
      'export const auth = defineAuth({',
      '  async status(ctx) {',
      '    const s = await ctx.store.get()',
      "    return s === null ? { state: 'unconfigured' } : { state: 'authenticated', method: s.method }",
      '  },',
      '  async authenticate(input, ctx) {',
      "    if (input.method === 'api-key') {",
      "      if (input.values.apiKey === 'synthetic-throw') throw new Error('leak ' + input.values.apiKey)",
      "      if (input.values.apiKey === 'synthetic-rejected') return { state: 'invalid', method: 'api-key', detail: 'rejected' }",
      "      await ctx.store.set({ method: 'api-key', apiKey: input.values.apiKey })",
      "      return { state: 'authenticated', method: 'api-key' }",
      '    }',
      "    if (input.method === 'browser') {",
      "      await ctx.interact({ kind: 'openLink', url: 'https://auth.example.invalid/authorize?state=synthetic' })",
      "      const cb = await ctx.interact({ kind: 'callback' })",
      "      const code = cb.reachable ? 'via-callback' : (await ctx.interact({ kind: 'code' })).code",
      "      await ctx.store.set({ method: 'browser', token: 'tok-' + code })",
      "      return { state: 'authenticated', method: 'browser' }",
      '    }',
      '    // deviceCode: 先に保存を試み（確定されてはならない）、表示の後は取消・期限まで待つ',
      "    await ctx.store.set({ method: 'device', token: 'partial' })",
      "    await ctx.interact({ kind: 'deviceCode', userCode: 'ABCD-EFGH', verificationUri: 'https://auth.example.invalid/device' })",
      '    await new Promise((_, reject) => {',
      "      const stop = () => { seen.push('aborted:' + TAG); reject(new Error('stopped')) }",
      '      if (ctx.signal.aborted) stop()',
      "      else ctx.signal.addEventListener('abort', stop, { once: true })",
      '    })',
      "    return { state: 'authenticated', method: 'device' }",
      '  },',
      '})',
    )
  }
  return lines.join(NL) + NL
}

interface Spec { name: string; auth?: AuthSchema; noExport?: boolean }
let assetNo = 0
function asset(tag: string, specs: Spec[]): { url: string; sha256: string } {
  const agents: Record<string, Record<string, unknown>> = {}
  for (const s of specs) {
    const a: Record<string, unknown> = { entry: `./${s.name}.mjs`, models: [{ key: 'main', value: 'main-model' }], defaultModel: 'main' }
    if (s.auth !== undefined) a['auth'] = s.auth
    agents[s.name] = a
  }
  const entries = [
    { path: 'manifest.json', data: JSON.stringify({ version: '1.0.0', agents }) },
    ...specs.map((s) => ({ path: `${s.name}.mjs`, data: pluginSource(`${tag}:${s.name}`, s.auth !== undefined && s.noExport !== true) })),
  ]
  const tgz = gzipSync(makeTar(entries))
  const path = `/auth${assetNo++}/${tag}.tar.gz`
  server.routes.set(path, { body: tgz })
  return { url: server.origin + path, sha256: sha(tgz) }
}

const allow = (url: string) => (url.startsWith(`${server.origin}/`) ? { allowed: true as const, ca: server.ca } : { allowed: false as const })
interface Place { baseDir: string; manifestPath: string; authDir: string }
function fresh(authTimeoutMs?: number): Place {
  const d = tmp('kuroco-auth-')
  kuroco.configure(d)
  setTestOverrides(null)
  const base = { resolveSourceAccess: allow, resolveReleaseUrl: (repo: string) => `${repo}/releases/latest` }
  setTestOverrides(authTimeoutMs === undefined ? base : { ...base, authTimeoutMs })
  return { baseDir: d, manifestPath: join(d, '.kuroco', 'agents.json'), authDir: join(d, '.kuroco', 'auth') }
}
async function load(tag: string, specs: Spec[]): Promise<void> { const a = asset(tag, specs); await kuroco.loadAgent(a.url, { sha256: a.sha256 }) }
function authOf(name: string): AgentAuthHandle {
  const info = kuroco.agents[name]
  assert.ok(info, `agent not listed: ${name}`)
  return info.auth
}
const storeFile = (p: Place, name: string): string => join(p.authDir, `${name}.json`)

/** 利用側のコード: model を生成して 1 回実行し、Plugin が読めた保護 store の中身を返す。 */
async function credentialSeenBy(name: string): Promise<unknown> {
  const agent = await kuroco.createAgent(name, {})
  const make = agent['main']
  assert.ok(make, 'model factory not found')
  const out: Message[] = []
  for await (const m of make().query({ prompt: 'go' })) { assert.equal(validateMessage(m).ok, true); out.push(m) }
  const text = out.flatMap((m) => (m.kind === 'assistant_block' ? [m.text] : []))[0]
  assert.ok(text !== undefined, 'the plugin did not answer')
  return JSON.parse(text) as unknown
}

type Answer = (req: AuthInteractionRequest) => AuthInteractionResponse | Promise<AuthInteractionResponse>
function host(supports: AuthInteractionKind[], answer: Answer, signal?: AbortSignal): AuthInteraction & { asked: AuthInteractionRequest[] } {
  const asked: AuthInteractionRequest[] = []
  const h = { supports, asked, request: async (req: AuthInteractionRequest): Promise<AuthInteractionResponse> => { asked.push(req); return answer(req) } }
  return signal === undefined ? h : { ...h, signal }
}
const oauthAnswer = (reachable: boolean): Answer => (req) => {
  if (req.kind === 'openLink') return { kind: 'openLink', opened: true }
  if (req.kind === 'callback') return { kind: 'callback', reachable }
  if (req.kind === 'code') return { kind: 'code', code: 'synthetic-code' }
  throw new Error(`unexpected interaction: ${req.kind}`)
}

test('auth: 宣言は登録だけで読める（import しない）。未対応・認証不要・未設定を区別する', async () => {
  fresh()
  loads().length = 0
  await load('t1', [{ name: 'agent-p', auth: SCHEMA }, { name: 'agent-none' }, { name: 'agent-open', auth: { methods: [] } }, { name: 'agent-noexp', auth: SCHEMA, noExport: true }])
  assert.deepEqual(authOf('agent-p').schema, SCHEMA)
  assert.equal(Object.isFrozen(authOf('agent-p').schema), true)
  assert.equal(authOf('agent-none').schema, null)
  assert.deepEqual(authOf('agent-open').schema, { methods: [] })
  // 未対応・認証不要は import せずに答える
  assert.deepEqual(await authOf('agent-none').status(), { state: 'unsupported' })
  assert.deepEqual(await authOf('agent-open').status(), { state: 'not_required' })
  assert.deepEqual(loads(), [])
  await rejects(() => authOf('agent-none').authenticate({ method: 'api-key', values: { apiKey: 'synthetic-key' } }), 'auth_unsupported')
  await rejects(() => authOf('agent-open').authenticate({ method: 'api-key', values: { apiKey: 'synthetic-key' } }), 'auth_not_required')
  assert.deepEqual(loads(), [])
  // 宣言はあるが auth export の無い Plugin は未対応
  assert.deepEqual(await authOf('agent-noexp').status(), { state: 'unsupported' })
  await rejects(() => authOf('agent-noexp').authenticate({ method: 'api-key', values: { apiKey: 'synthetic-key' } }), 'auth_unsupported')
  assert.deepEqual(await authOf('agent-p').status(), { state: 'unconfigured' })
  // 束縛はあるが未認証の model は null を読む
  assert.equal(await credentialSeenBy('agent-p'), null)
})

test('auth: form の認証は保護 store（0600）へだけ保存し、台帳へ秘密を書かず、model instance から読める', async () => {
  const p = fresh()
  await load('t2', [{ name: 'agent-p', auth: SCHEMA }, { name: 'agent-q', auth: SCHEMA }])
  const auth = authOf('agent-p')
  await rejects(() => auth.authenticate({ method: 'password' }), 'auth_input_invalid')
  await rejects(() => auth.authenticate({ method: 'api-key', values: {} }), 'auth_input_invalid')
  assert.equal(existsSync(storeFile(p, 'agent-p')), false)
  // Plugin が拒否した結末は AuthStatus で返り、保存しない
  assert.deepEqual(await auth.authenticate({ method: 'api-key', values: { apiKey: 'synthetic-rejected' } }), { state: 'invalid', method: 'api-key', detail: 'rejected' })
  assert.equal(existsSync(storeFile(p, 'agent-p')), false)
  // Plugin の例外の文面（秘密を含み得る）は引き継がない
  const err = await rejects(() => auth.authenticate({ method: 'api-key', values: { apiKey: 'synthetic-throw' } }), 'auth_failed')
  assert.equal(String((err as Error).message).includes('synthetic-throw'), false)
  assert.equal(existsSync(storeFile(p, 'agent-p')), false)

  assert.deepEqual(await auth.authenticate({ method: 'api-key', values: { apiKey: 'synthetic-key' } }), { state: 'authenticated', method: 'api-key' })
  assert.deepEqual(await authOf('agent-p').status(), { state: 'authenticated', method: 'api-key' })
  assert.equal(readFileSync(p.manifestPath, 'utf8').includes('synthetic-key'), false)
  assert.equal(readFileSync(storeFile(p, 'agent-p'), 'utf8').includes('synthetic-key'), true)
  if (process.platform !== 'win32') {
    assert.equal(statSync(storeFile(p, 'agent-p')).mode & 0o777, 0o600)
    assert.equal(statSync(p.authDir).mode & 0o777, 0o700)
  }
  assert.deepEqual(await credentialSeenBy('agent-p'), { method: 'api-key', apiKey: 'synthetic-key' })
  // 別の agent へは渡らない
  assert.deepEqual(await authOf('agent-q').status(), { state: 'unconfigured' })
  assert.equal(await credentialSeenBy('agent-q'), null)
})

test('auth: oauth は Host の対話（openLink / callback / code）を通し、未対応の対話・不正な応答では保存しない', async () => {
  const p = fresh()
  await load('t3', [{ name: 'agent-p', auth: SCHEMA }])
  const auth = authOf('agent-p')
  // 対話の窓口なし
  await rejects(() => auth.authenticate({ method: 'browser' }), 'auth_interaction_unsupported')
  // callback を実行できない Host
  const partial = host(['openLink'], oauthAnswer(true))
  await rejects(() => auth.authenticate({ method: 'browser' }, partial), 'auth_interaction_unsupported')
  assert.deepEqual(partial.asked.map((r) => r.kind), ['openLink'])
  // 要求と種類の違う応答
  const wrong = host(['openLink', 'callback', 'code'], () => ({ kind: 'code', code: 'synthetic-code' }))
  await rejects(() => auth.authenticate({ method: 'browser' }, wrong), 'auth_interaction_invalid')
  // 窓口の形が不正
  await rejects(() => auth.authenticate({ method: 'browser' }, { supports: ['popup'], request: async () => ({ kind: 'openLink', opened: true }) } as unknown as AuthInteraction), 'auth_interaction_invalid')
  assert.equal(existsSync(storeFile(p, 'agent-p')), false)
  assert.deepEqual(await auth.status(), { state: 'unconfigured' })

  // callback に到達できない Host は code の入力へ切り替わる
  const remote = host(['openLink', 'callback', 'code'], oauthAnswer(false))
  assert.deepEqual(await auth.authenticate({ method: 'browser' }, remote), { state: 'authenticated', method: 'browser' })
  assert.deepEqual(remote.asked.map((r) => r.kind), ['openLink', 'callback', 'code'])
  assert.deepEqual(await credentialSeenBy('agent-p'), { method: 'browser', token: 'tok-synthetic-code' })
  // callback に到達できる Host は code を求められない
  const local = host(['openLink', 'callback', 'code'], oauthAnswer(true))
  assert.deepEqual(await auth.authenticate({ method: 'browser' }, local), { state: 'authenticated', method: 'browser' })
  assert.deepEqual(local.asked.map((r) => r.kind), ['openLink', 'callback'])
  assert.deepEqual(await credentialSeenBy('agent-p'), { method: 'browser', token: 'tok-via-callback' })
})

test('auth: 試行は agent ごとに同時に 1 つ。取消は auth_cancelled で終わり、途中の保存を確定せず、Plugin を signal で止める', async () => {
  const p = fresh()
  await load('t4', [{ name: 'agent-p', auth: SCHEMA }, { name: 'agent-q', auth: SCHEMA }])
  const auth = authOf('agent-p')
  seen().length = 0
  const ac = new AbortController()
  let shown: () => void = () => {}
  const asked = new Promise<void>((r) => { shown = r })
  const h = host(['deviceCode'], () => { shown(); return { kind: 'deviceCode', shown: true } }, ac.signal)
  const first = rejects(() => auth.authenticate({ method: 'device' }, h), 'auth_cancelled')
  // 並行する 2 つ目は、handle を取り直しても拒否する
  await rejects(() => auth.authenticate({ method: 'api-key', values: { apiKey: 'synthetic-key' } }), 'auth_attempt_conflict')
  await rejects(() => authOf('agent-p').authenticate({ method: 'device' }, h), 'auth_attempt_conflict')
  // 別の agent の試行は妨げない
  assert.deepEqual(await authOf('agent-q').authenticate({ method: 'api-key', values: { apiKey: 'synthetic-other' } }), { state: 'authenticated', method: 'api-key' })
  await asked
  await sleep(30)
  assert.deepEqual(h.asked.map((r) => r.kind), ['deviceCode'])
  ac.abort()
  await first
  await sleep(10)
  assert.deepEqual(seen(), ['aborted:t4:agent-p'])
  assert.equal(existsSync(storeFile(p, 'agent-p')), false)
  assert.deepEqual(await auth.status(), { state: 'unconfigured' })
  // 取消済みの signal で始めた試行も 1 回だけ auth_cancelled で終わり、Plugin は呼ばれない
  seen().length = 0
  await rejects(() => auth.authenticate({ method: 'device' }, h), 'auth_cancelled')
  assert.deepEqual(seen(), [])
  // 終端の後は次の試行を受け付ける
  assert.deepEqual(await auth.authenticate({ method: 'api-key', values: { apiKey: 'synthetic-key' } }), { state: 'authenticated', method: 'api-key' })
  assert.deepEqual(await credentialSeenBy('agent-p'), { method: 'api-key', apiKey: 'synthetic-key' })
})

test('auth: 期限は auth_timeout で終わり、既存の保存を変更しない', async () => {
  const p = fresh(150)
  await load('t5', [{ name: 'agent-p', auth: SCHEMA }])
  const auth = authOf('agent-p')
  assert.deepEqual(await auth.authenticate({ method: 'api-key', values: { apiKey: 'synthetic-key' } }), { state: 'authenticated', method: 'api-key' })
  const before = readFileSync(storeFile(p, 'agent-p'), 'utf8')
  const h = host(['deviceCode'], () => ({ kind: 'deviceCode', shown: true }))
  await rejects(() => auth.authenticate({ method: 'device' }, h), 'auth_timeout')
  assert.equal(readFileSync(storeFile(p, 'agent-p'), 'utf8'), before)
  assert.deepEqual(await auth.status(), { state: 'authenticated', method: 'api-key' })
  await rejects(() => setTestOverrides({ authTimeoutMs: 0 }), 'invalid_config')
})

test('auth: 同名で配布元の違う登録へは保存済みの秘密を渡さない。未登録は unknown_agent', async () => {
  const p = fresh()
  await load('t6', [{ name: 'agent-p', auth: SCHEMA }])
  const auth = authOf('agent-p')
  assert.deepEqual(await auth.authenticate({ method: 'api-key', values: { apiKey: 'synthetic-key' } }), { state: 'authenticated', method: 'api-key' })
  // 登録中の名前は、別の配布元からは上書きできない
  const other = asset('t6b', [{ name: 'agent-p', auth: SCHEMA }])
  await rejects(() => kuroco.loadAgent(other.url, { sha256: other.sha256 }), 'agent_name_taken')
  assert.deepEqual(await auth.status(), { state: 'authenticated', method: 'api-key' })
  // 削除してから、同じ名前を別の配布元で登録し直す（保護 store の file は残っている）
  await kuroco.removeAgent('agent-p')
  assert.equal(existsSync(storeFile(p, 'agent-p')), true)
  await kuroco.loadAgent(other.url, { sha256: other.sha256 })
  assert.deepEqual(await authOf('agent-p').status(), { state: 'unconfigured' })
  assert.equal(await credentialSeenBy('agent-p'), null)
  await kuroco.removeAgent('agent-p')
  await rejects(() => auth.status(), 'unknown_agent')
  await rejects(() => auth.authenticate({ method: 'api-key', values: { apiKey: 'synthetic-key' } }), 'unknown_agent')
})

// ---- 共通 MCP App adapter（Host の MCP server へ載せる tool / resource / handler） ----
interface View {
  state?: string; attemptId?: string; requestId?: string; agent?: string
  request?: AuthInteractionRequest; status?: { state: string; method?: string }; error?: { code: string; message: string }
  agents?: Array<{ name: string; schema: unknown; status?: unknown; error?: { code: string } }>; supports?: string[]
}
const view = (r: McpToolResult): View => r.structuredContent as View
const T = AUTH_APP_TOOLS

test('mcp app: 独立した server を持たず、tool 定義・ui resource・handler だけを返す。画面は Kuroco の 1 枚で外部参照が無い', async () => {
  fresh()
  const app = createAuthMcpApp(kuroco)
  assert.deepEqual(Object.keys(app).sort(), ['callTool', 'close', 'readResource', 'resources', 'tools'])
  assert.deepEqual(app.tools.map((t) => t.name), ['kuroco_auth_status', 'kuroco_auth_start', 'kuroco_auth_respond', 'kuroco_auth_cancel'])
  for (const t of app.tools) {
    const ui = t._meta['ui'] as { resourceUri: string; visibility: string[] }
    assert.equal(ui.resourceUri, AUTH_APP_RESOURCE_URI)
    // model から見えるのは状態の照会だけ。秘密を受ける tool は app 専用
    assert.deepEqual([...ui.visibility], t.name === T.status ? ['model', 'app'] : ['app'])
  }
  assert.deepEqual(app.resources.map((r) => ({ ...r })), [{ uri: 'ui://kuroco/auth', name: 'Kuroco authentication', mimeType: AUTH_APP_MIME_TYPE }])
  const res = app.readResource(AUTH_APP_RESOURCE_URI)
  assert.equal(res.contents.length, 1)
  const html = res.contents[0]?.text ?? ''
  assert.equal(res.contents[0]?.mimeType, 'text/html;profile=mcp-app')
  assert.equal(html.startsWith('<!doctype html>'), true)
  assert.equal(/src=|http:|https:|innerHTML|synthetic/.test(html), false)
  assert.throws(() => app.readResource('ui://other/auth'), (e: unknown) => codeOf(e) === 'unknown_resource')
  const unknown = await app.callTool('other_tool')
  assert.equal(unknown.isError, true)
  assert.equal(view(unknown).error?.code, 'unknown_tool')
  assert.throws(() => createAuthMcpApp(kuroco, { supports: ['popup'] as unknown as AuthInteractionKind[] }), (e: unknown) => codeOf(e) === 'invalid_arguments')
  const none = await app.callTool(T.status)
  assert.deepEqual(view(none).agents, [])
  assert.equal(none.content[0]?.text, 'kuroco auth: no agents')
})

test('mcp app: 状態の照会は宣言と状態だけを返す。form の入力は保護 store へだけ届き、結果へ秘密を返さない', async () => {
  const p = fresh()
  await load('m2', [{ name: 'agent-p', auth: SCHEMA }, { name: 'agent-none' }])
  const app = createAuthMcpApp(kuroco)
  const st = await app.callTool(T.status)
  const byName = new Map((view(st).agents ?? []).map((a) => [a.name, a]))
  assert.deepEqual([...byName.keys()].sort(), ['agent-none', 'agent-p'])
  assert.deepEqual(byName.get('agent-p'), { name: 'agent-p', schema: SCHEMA, status: { state: 'unconfigured' } })
  assert.deepEqual(byName.get('agent-none'), { name: 'agent-none', schema: null, status: { state: 'unsupported' } })
  assert.deepEqual(view(st).supports, ['openLink', 'callback', 'code', 'deviceCode', 'secret'].filter((k) => (view(st).supports ?? []).includes(k)))
  assert.equal((view(st).supports ?? []).length, 5)
  assert.equal((st.content[0]?.text ?? '').includes('agent-p=unconfigured'), true)
  const one = await app.callTool(T.status, { agent: 'agent-p' })
  assert.deepEqual((view(one).agents ?? []).map((a) => a.name), ['agent-p'])
  const nope = await app.callTool(T.status, { agent: 'agent-x' })
  assert.equal(nope.isError, true)
  assert.equal(view(nope).error?.code, 'unknown_agent')
  const extra = await app.callTool(T.start, { agent: 'agent-p', method: 'api-key', extra: 1 })
  assert.equal(extra.isError, true)
  assert.equal(view(extra).error?.code, 'invalid_arguments')
  // 試行の失敗は、その試行の結末（state: failed）として返る
  const empty = view(await app.callTool(T.start, { agent: 'agent-p', method: 'api-key', values: {} }))
  assert.equal(empty.state, 'failed')
  assert.equal(empty.error?.code, 'auth_input_invalid')
  const unsupported = view(await app.callTool(T.start, { agent: 'agent-none', method: 'api-key', values: { apiKey: 'synthetic-key' } }))
  assert.equal(unsupported.error?.code, 'auth_unsupported')
  const thrown = await app.callTool(T.start, { agent: 'agent-p', method: 'api-key', values: { apiKey: 'synthetic-throw' } })
  assert.equal(view(thrown).error?.code, 'auth_failed')
  assert.equal(JSON.stringify(thrown).includes('synthetic-throw'), false)
  assert.equal(existsSync(storeFile(p, 'agent-p')), false)

  const done = await app.callTool(T.start, { agent: 'agent-p', method: 'api-key', values: { apiKey: 'synthetic-key' } })
  assert.equal(done.isError, undefined)
  assert.equal(view(done).state, 'done')
  assert.deepEqual(view(done).status, { state: 'authenticated', method: 'api-key' })
  assert.equal(JSON.stringify(done).includes('synthetic-key'), false)
  assert.equal(readFileSync(storeFile(p, 'agent-p'), 'utf8').includes('synthetic-key'), true)
  const after = await app.callTool(T.status, { agent: 'agent-p' })
  assert.deepEqual((view(after).agents ?? [])[0]?.status, { state: 'authenticated', method: 'api-key' })
  assert.equal(JSON.stringify(after).includes('synthetic-key'), false)
  assert.deepEqual(await credentialSeenBy('agent-p'), { method: 'api-key', apiKey: 'synthetic-key' })
})

test('mcp app: oauth の対話を試行と要求の ID で中継する。合わない応答は試行へ渡さず、答え直せる', async () => {
  const p = fresh()
  await load('m3', [{ name: 'agent-p', auth: SCHEMA }])
  const app = createAuthMcpApp(kuroco)
  let v = view(await app.callTool(T.start, { agent: 'agent-p', method: 'browser' }))
  assert.equal(v.state, 'interaction')
  assert.equal(v.request?.kind, 'openLink')
  assert.equal((v.request as { url?: string }).url, 'https://auth.example.invalid/authorize?state=synthetic')
  const attemptId = v.attemptId
  assert.equal(typeof attemptId, 'string')
  // 進行中は 2 つ目の試行を始められない（runtime の拒否がそのまま結末になる）
  const second = view(await app.callTool(T.start, { agent: 'agent-p', method: 'api-key', values: { apiKey: 'synthetic-key' } }))
  assert.equal(second.state, 'failed')
  assert.equal(second.error?.code, 'auth_attempt_conflict')
  const stale = await app.callTool(T.respond, { attemptId, requestId: 'other-request', response: { kind: 'openLink', opened: true } })
  assert.equal(stale.isError, true)
  assert.equal(view(stale).error?.code, 'auth_interaction_invalid')
  const wrong = await app.callTool(T.respond, { attemptId, requestId: v.requestId, response: { kind: 'code', code: 'synthetic-code' } })
  assert.equal(wrong.isError, true)
  assert.equal(view(wrong).error?.code, 'auth_interaction_invalid')
  assert.equal(JSON.stringify(wrong).includes('synthetic-code'), false)
  // 試行は続いている
  v = view(await app.callTool(T.respond, { attemptId, requestId: v.requestId, response: { kind: 'openLink', opened: true } }))
  assert.equal(v.request?.kind, 'callback')
  v = view(await app.callTool(T.respond, { attemptId, requestId: v.requestId, response: { kind: 'callback', reachable: false } }))
  assert.equal(v.request?.kind, 'code')
  const last = await app.callTool(T.respond, { attemptId, requestId: v.requestId, response: { kind: 'code', code: 'synthetic-code' } })
  assert.equal(view(last).state, 'done')
  assert.deepEqual(view(last).status, { state: 'authenticated', method: 'browser' })
  assert.equal(/synthetic-code|tok-/.test(JSON.stringify(last)), false)
  assert.equal(existsSync(storeFile(p, 'agent-p')), true)
  assert.deepEqual(await credentialSeenBy('agent-p'), { method: 'browser', token: 'tok-synthetic-code' })
  // 終端の後の応答・取消は拒否する
  const late = await app.callTool(T.respond, { attemptId, requestId: v.requestId, response: { kind: 'code', code: 'synthetic-code' } })
  assert.equal(view(late).error?.code, 'auth_interaction_invalid')
  const lateCancel = await app.callTool(T.cancel, { attemptId })
  assert.equal(view(lateCancel).error?.code, 'auth_interaction_invalid')
})

test('mcp app: 取消と close は試行を auth_cancelled で終わらせ、保存しない。Host が実行できない対話は未対応で終わる', async () => {
  const p = fresh()
  await load('m4', [{ name: 'agent-p', auth: SCHEMA }])
  const limited = createAuthMcpApp(kuroco, { supports: ['openLink'] })
  assert.deepEqual(view(await limited.callTool(T.status)).supports, ['openLink'])
  let v = view(await limited.callTool(T.start, { agent: 'agent-p', method: 'browser' }))
  assert.equal(v.request?.kind, 'openLink')
  v = view(await limited.callTool(T.respond, { attemptId: v.attemptId, requestId: v.requestId, response: { kind: 'openLink', opened: true } }))
  assert.equal(v.state, 'failed')
  assert.equal(v.error?.code, 'auth_interaction_unsupported')

  const app = createAuthMcpApp(kuroco)
  seen().length = 0
  v = view(await app.callTool(T.start, { agent: 'agent-p', method: 'device' }))
  assert.equal(v.request?.kind, 'deviceCode')
  assert.equal((v.request as { userCode?: string }).userCode, 'ABCD-EFGH')
  // 表示の後は承認待ち。待っている間に取り消せる
  const waiting = app.callTool(T.respond, { attemptId: v.attemptId, requestId: v.requestId, response: { kind: 'deviceCode', shown: true } })
  await sleep(30)
  const cancelled = view(await app.callTool(T.cancel, { attemptId: v.attemptId }))
  assert.equal(cancelled.state, 'failed')
  assert.equal(cancelled.error?.code, 'auth_cancelled')
  assert.equal(view(await waiting).error?.code, 'auth_cancelled')
  await sleep(10)
  assert.deepEqual(seen(), ['aborted:m4:agent-p'])
  assert.equal(existsSync(storeFile(p, 'agent-p')), false)

  // 対話に答えないまま Host が終わる時
  v = view(await app.callTool(T.start, { agent: 'agent-p', method: 'device' }))
  assert.equal(v.state, 'interaction')
  await app.close()
  const gone = await app.callTool(T.respond, { attemptId: v.attemptId, requestId: v.requestId, response: { kind: 'deviceCode', shown: true } })
  assert.equal(view(gone).error?.code, 'auth_interaction_invalid')
  assert.equal(existsSync(storeFile(p, 'agent-p')), false)
  assert.deepEqual(await authOf('agent-p').status(), { state: 'unconfigured' })
  // 終端の後は次の試行を受け付ける
  const done = view(await app.callTool(T.start, { agent: 'agent-p', method: 'api-key', values: { apiKey: 'synthetic-key' } }))
  assert.equal(done.state, 'done')
})

const failed = await runAll()
await server.close()
process.exit(failed > 0 ? 1 : 0)
