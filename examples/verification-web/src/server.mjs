#!/usr/bin/env node
/**
 * 検証用 Web サーバー（Kuroco #21）。依存なし（node:http）。既定は 127.0.0.1 だけで待ち受ける。
 *   node src/server.mjs [--host 127.0.0.1] [--port 17721] [--config .local/config.json]
 * ブラウザへ出すのは取得結果・message・承認要求だけ。実行・環境変数・実行ファイルの場所はサーバー側の設定に閉じる。
 * 設定（git 管理外）: { sources: [{ id, label, versionListUrl, localNodeModules?, hideUrl? }],
 *                      agentOptions?: { [agent]: { options?: object, envInherit?: string[] } }, allowedHosts?: string[] }
 */
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createLoadAgent } from './load-agent.mjs'
import { createKuroco, openInput } from './kuroco.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const host = arg('host', '127.0.0.1')
const port = Number(arg('port', '17721'))
const configPath = resolve(arg('config', join(root, '.local/config.json')))
const configDir = dirname(configPath)
const config = JSON.parse(readFileSync(configPath, 'utf8'))
const storeDir = resolve(arg('store', join(root, '.local/store')))
const workDir = resolve(arg('work', join(root, '.local/work')))
mkdirSync(workDir, { recursive: true })

// ---- LAN 公開用の任意オプション（既定では無効。loopback 以外で待ち受ける時は TLS とパスコードを必須にする） ----
//   --tls-cert <pem> --tls-key <pem> --auth-file <権限 600 のパスコード> --allow-cidr 192.168.1.0/24[,..]
const tlsCert = arg('tls-cert'), tlsKey = arg('tls-key'), authFile = arg('auth-file')
const tls = tlsCert && tlsKey ? { cert: readFileSync(resolve(tlsCert)), key: readFileSync(resolve(tlsKey)) } : null
const scheme = tls ? 'https' : 'http'
let passHash = null
if (authFile) {
  if (!tls) throw new Error('--auth-file は --tls-cert / --tls-key と一緒に使う（平文 HTTP にパスコードを載せない）')
  if (statSync(resolve(authFile)).mode & 0o077) throw new Error('--auth-file の権限は 600 にする')
  const pc = readFileSync(resolve(authFile), 'utf8').trim()
  if (pc.length < 16) throw new Error('--auth-file のパスコードは 16 文字以上')
  passHash = createHash('sha256').update(pc).digest()
}
if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !passHash) throw new Error('loopback 以外で待ち受ける時は --tls-cert / --tls-key / --auth-file が必要')
const ip4 = (a) => { const m = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a ?? ''); return m && m.slice(1).every((x) => +x <= 255) ? ((+m[1] << 24) | (+m[2] << 16) | (+m[3] << 8) | +m[4]) >>> 0 : null }
const cidrs = (arg('allow-cidr') ?? '').split(',').filter(Boolean).map((c) => { const [a, b] = c.split('/'); const bits = Number(b ?? 32); const n = ip4(a); if (n === null || !(bits >= 0 && bits <= 32)) throw new Error('--allow-cidr が不正: ' + c); const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0; return { net: (n & mask) >>> 0, mask } })
const remoteOk = (a) => { if (cidrs.length === 0) return true; const n = ip4(a); return n !== null && cidrs.some((c) => ((n & c.mask) >>> 0) === c.net) }
const tokens = new Map(), loginFails = []
const SESSION_MS = 12 * 3600 * 1000
const HTML_HEAD = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; form-action 'self'", 'x-content-type-options': 'nosniff' }
const LOGIN_HTML = '<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>検証 Web ログイン</title><body style="font-family:sans-serif;max-width:24rem;margin:3rem auto"><h1 style="font-size:1.1rem">検証 Web（模擬専用）</h1><form method="post" action="/login"><label>パスコード <input type="password" name="passcode" autocomplete="off" autofocus required></label> <button type="submit">入る</button></form></body></html>'

const isUrl = (s) => /^[a-z][a-z0-9+.-]*:/i.test(s)
const sources = new Map()
for (const s of config.sources ?? []) {
  sources.set(s.id, {
    id: s.id, label: s.label ?? s.id, hideUrl: s.hideUrl === true || passHash !== null, // パスコードありの公開では、取得元の場所（ローカルの絶対パスを含む）を画面へ出さない
    versionListUrl: isUrl(s.versionListUrl) ? s.versionListUrl : resolve(configDir, s.versionListUrl),
    localNodeModules: s.localNodeModules ? resolve(configDir, s.localNodeModules) : undefined,
    last: null,
  })
}
const allowedHttps = new Set([...sources.values()].map((s) => s.versionListUrl).filter((u) => u.startsWith('https:')).map((u) => new URL(u).origin))
const loader = createLoadAgent({ storeDir, resolveSourceAccess: (url) => ({ allowed: allowedHttps.has(new URL(url).origin) }) })

/** ローカルで組み立てたアセットの隣にある source.json（ビルド元の commit）。実行物の版とは別に表示する。 */
function buildInfo(src) {
  if (isUrl(src.versionListUrl) && !src.versionListUrl.startsWith('file:')) return null
  try {
    const p = src.versionListUrl.startsWith('file:') ? fileURLToPath(src.versionListUrl) : src.versionListUrl
    const j = JSON.parse(readFileSync(join(dirname(p), 'source.json'), 'utf8'))
    return { commit: j.commit ?? null, dirty: j.dirty === true, packedAt: j.packedAt ?? null }
  } catch { return null }
}
const sourceView = (s) => ({ id: s.id, label: s.label, url: s.hideUrl ? null : s.versionListUrl, build: buildInfo(s), last: s.last })

// ---- セッション ----
const sessions = new Map()
const MAX_LIVE = 6, MAX_KEPT = 24, MAX_EVENTS = 5000

function emit(s, ev) {
  const e = { seq: ++s.seq, at: new Date().toISOString(), ...ev }
  s.events.push(e)
  if (s.events.length > MAX_EVENTS) s.events.shift()
  for (const l of s.listeners) l(e)
}
const jsonSafe = (v) => { try { return JSON.parse(JSON.stringify(v)) } catch { return { unserializable: String(v) } } }

async function createSession(body) {
  if ([...sessions.values()].filter((x) => !x.ended).length >= MAX_LIVE) throw Object.assign(new Error('同時セッション数の上限'), { code: 'too_many_sessions', status: 429 })
  const agent = loader.getAgent(String(body.agent ?? ''))
  const model = await agent.getModel(body.model ? String(body.model) : undefined)
  const extra = config.agentOptions?.[agent.name] ?? {}
  const s = { id: randomUUID(), agent: agent.name, model: body.model || agent.info().defaultModel, seq: 0, events: [], listeners: new Set(), pending: new Map(), ended: false, sessionId: null }
  const canUseTool = (toolName, input, opt) => new Promise((done) => {
    const requestId = randomUUID()
    const finish = (r, by) => { if (!s.pending.delete(requestId)) return; opt?.signal?.removeEventListener?.('abort', onAbort); emit(s, { type: 'permission_resolved', requestId, behavior: r.behavior, by }); done(r) }
    const onAbort = () => finish({ behavior: 'deny', message: '中断された' }, 'abort')
    s.pending.set(requestId, { finish, input })
    opt?.signal?.addEventListener?.('abort', onAbort, { once: true })
    emit(s, { type: 'permission', requestId, toolName, input: jsonSafe(input), question: Array.isArray(input?.questions) })
    if (opt?.signal?.aborted) onAbort()
  })
  const str = (v) => (typeof v === 'string' && v !== '' ? v : undefined)
  const options = {
    ...(extra.options ?? {}),
    cwd: extra.options?.cwd ?? workDir,
    ...(Array.isArray(extra.envInherit) ? { env: Object.fromEntries(extra.envInherit.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])) } : {}),
    ...(str(body.resume) ? { resume: body.resume } : {}),
    ...(str(body.sessionId) ? { sessionId: body.sessionId } : {}),
    ...(str(body.permissionMode) ? { permissionMode: body.permissionMode } : {}),
    ...(str(body.systemPrompt) ? { systemPrompt: body.systemPrompt } : {}),
    canUseTool,
  }
  s.kuroco = createKuroco({ model, ...options })
  s.input = openInput()
  s.query = s.kuroco.query({ prompt: s.input })
  sessions.set(s.id, s)
  emit(s, { type: 'opened', agent: s.agent, model: s.model, resume: str(body.resume) ?? null, requestedSessionId: str(body.sessionId) ?? null })
  ;(async () => {
    try {
      for await (const m of s.query) {
        if (typeof m?.sessionId === 'string' && m.sessionId) s.sessionId = m.sessionId
        emit(s, { type: 'message', message: jsonSafe(m) })
      }
    } catch (e) {
      emit(s, { type: 'error', code: e?.code ?? null, message: String(e?.message ?? e) })
    } finally {
      s.ended = true
      s.input.close()
      for (const p of [...s.pending.values()]) p.finish({ behavior: 'deny', message: 'セッションが終了した' }, 'end')
      emit(s, { type: 'end', sessionId: s.sessionId })
      const old = [...sessions.values()].filter((x) => x.ended)
      for (const x of old.slice(0, Math.max(0, old.length - MAX_KEPT))) sessions.delete(x.id)
    }
  })()
  return { id: s.id, agent: s.agent, model: s.model }
}

function closeSession(s) {
  s.input.close()
  // 入力を閉じても終わらない時は、出力側も閉じる
  setTimeout(() => { if (!s.ended) void Promise.resolve(s.query.return?.()).catch(() => {}) }, 3000).unref()
}

// ---- HTTP ----
const STATIC = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'] }
const send = (res, status, obj) => { const b = JSON.stringify(obj); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(b) }
const fail = (status, code, message) => Object.assign(new Error(message), { status, code })
async function readJson(req) {
  if (!/^application\/json/i.test(req.headers['content-type'] ?? '')) throw fail(415, 'bad_content_type', 'content-type は application/json')
  const chunks = []; let n = 0
  for await (const c of req) { n += c.length; if (n > 65536) throw fail(413, 'too_large', '本文が大きすぎる'); chunks.push(c) }
  try { const j = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); if (typeof j !== 'object' || j === null) throw 0; return j } catch { throw fail(400, 'bad_json', '本文が JSON でない') }
}
const okHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, `${host}:${port}`, ...(config.allowedHosts ?? [])])

async function handle(req, res) {
  // DNS rebinding と他サイトからの POST を弾く
  if (!okHosts.has(req.headers.host ?? '')) throw fail(403, 'bad_host', 'Host が許可外')
  if (!remoteOk(req.socket.remoteAddress)) throw fail(403, 'bad_remote', '接続元が許可外')
  if (req.headers.origin && req.headers.origin !== `${scheme}://${req.headers.host}`) throw fail(403, 'bad_origin', 'Origin が許可外')
  const u = new URL(req.url ?? '/', 'http://x')
  const p = u.pathname.split('/').filter(Boolean)
  if (passHash) {
    // パスコードのログイン（cookie は HttpOnly / Secure / SameSite=Strict）。GET 以外は同一 Origin の明示を必須にする
    const tok = /(?:^|;\s*)kvw_session=([a-f0-9]{64})/.exec(req.headers.cookie ?? '')?.[1]
    const authed = tok !== undefined && (tokens.get(tok) ?? 0) > Date.now()
    if (req.method !== 'GET' && req.headers.origin !== `${scheme}://${req.headers.host}`) throw fail(403, 'bad_origin', 'Origin が必要')
    if (u.pathname === '/login') {
      if (req.method === 'GET') { res.writeHead(200, HTML_HEAD); return res.end(LOGIN_HTML) }
      if (req.method !== 'POST') throw fail(405, 'method', 'method')
      const now = Date.now()
      while (loginFails.length && loginFails[0] < now - 60000) loginFails.shift()
      if (loginFails.length >= 5) throw fail(429, 'too_many_attempts', '試行が多すぎる。1 分待つ')
      if (!/^application\/x-www-form-urlencoded/i.test(req.headers['content-type'] ?? '')) throw fail(415, 'bad_content_type', 'content-type')
      const chunks = []; let n = 0
      for await (const c of req) { n += c.length; if (n > 1024) throw fail(413, 'too_large', '本文が大きすぎる'); chunks.push(c) }
      const given = createHash('sha256').update(new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('passcode') ?? '').digest()
      if (!timingSafeEqual(given, passHash)) { loginFails.push(now); console.error(`[login] 失敗 from ${req.socket.remoteAddress}`); throw fail(401, 'bad_passcode', 'パスコードが違う') }
      const t = randomBytes(32).toString('hex')
      tokens.set(t, now + SESSION_MS)
      for (const [k, v] of tokens) if (v < now) tokens.delete(k)
      console.error(`[login] 成功 from ${req.socket.remoteAddress}`)
      res.writeHead(303, { location: '/', 'set-cookie': `kvw_session=${t}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`, 'cache-control': 'no-store' })
      return res.end()
    }
    if (!authed) {
      if (req.method === 'GET' && STATIC[u.pathname]) { res.writeHead(302, { location: '/login', 'cache-control': 'no-store' }); return res.end() }
      throw fail(401, 'unauthorized', 'ログインが必要')
    }
    if (u.pathname === '/logout' && req.method === 'POST') { tokens.delete(tok); res.writeHead(303, { location: '/login', 'set-cookie': 'kvw_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0', 'cache-control': 'no-store' }); return res.end() }
  }
  if (req.method === 'GET' && STATIC[u.pathname]) {
    const [f, type] = STATIC[u.pathname]
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'", 'x-content-type-options': 'nosniff' })
    return res.end(readFileSync(join(root, 'public', f)))
  }
  if (p[0] !== 'api') throw fail(404, 'not_found', 'not found')
  if (req.method === 'GET' && p[1] === 'state') {
    return send(res, 200, {
      host: { platform: process.platform, arch: process.arch, runtime: globalThis.Bun ? 'bun' : 'node' },
      sources: [...sources.values()].map(sourceView),
      agents: loader.listAgents().map((n) => { const a = loader.getAgent(n); const i = a.info(); const src = [...sources.values()].find((x) => x.last?.ok && x.last.info.agent === n); return { ...i, source: src?.hideUrl ? null : i.source, sourceId: src?.id ?? null, models: a.listModels() } }),
    })
  }
  if (req.method === 'POST' && p[1] === 'load') {
    const b = await readJson(req)
    const src = sources.get(String(b.sourceId ?? ''))
    if (!src) throw fail(404, 'source_not_found', '取得元が設定に無い')
    const at = new Date().toISOString()
    try {
      const info = await loader.load({ versionListUrl: src.versionListUrl, ...(b.version ? { version: String(b.version) } : {}), ...(b.expectedDigest ? { expectedDigest: String(b.expectedDigest) } : {}), ...(src.localNodeModules ? { localNodeModules: src.localNodeModules } : {}) })
      src.last = { ok: true, at, info: { ...info, source: src.hideUrl ? null : info.source } }
    } catch (e) {
      // 失敗は画面へそのまま出す。前回ロード済みの実体が残っていても、この取得元の表示は失敗にする
      src.last = { ok: false, at, code: e?.code ?? 'load_failed', message: src.hideUrl ? '取得または検証に失敗（詳細はサーバーのログ）' : String(e?.message ?? e) }
      if (src.hideUrl) console.error(`[load ${src.id}] ${e?.code ?? ''} ${e?.message ?? e}`)
    }
    return send(res, src.last.ok ? 200 : 400, sourceView(src))
  }
  if (p[1] === 'sessions') {
    if (req.method === 'POST' && p.length === 2) return send(res, 200, await createSession(await readJson(req)))
    const s = sessions.get(p[2] ?? '')
    if (!s) throw fail(404, 'session_not_found', 'セッションが無い')
    if (req.method === 'GET' && p[3] === 'events') {
      const after = Number(req.headers['last-event-id'] ?? u.searchParams.get('after') ?? 0) || 0
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' })
      const write = (e) => { res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`); if (e.type === 'end') { s.listeners.delete(write); res.end() } }
      for (const e of s.events) if (e.seq > after) write(e)
      if (!res.writableEnded) { s.listeners.add(write); req.on('close', () => s.listeners.delete(write)) }
      return
    }
    if (req.method !== 'POST') throw fail(405, 'method', 'method')
    const b = await readJson(req)
    if (p[3] === 'input') {
      if (typeof b.text !== 'string' || b.text === '') throw fail(400, 'bad_input', 'text が無い')
      if (s.ended || !s.input.push(b.text)) throw fail(409, 'session_ended', 'セッションは終了している')
      emit(s, { type: 'input', text: b.text })
      return send(res, 200, { ok: true })
    }
    if (p[3] === 'abort') { emit(s, { type: 'abort_requested' }); await s.kuroco.abort(); return send(res, 200, { ok: true }) }
    if (p[3] === 'close') { emit(s, { type: 'close_requested' }); closeSession(s); return send(res, 200, { ok: true }) }
    if (p[3] === 'permission') {
      const pend = s.pending.get(String(b.requestId ?? ''))
      if (!pend) throw fail(404, 'request_not_found', '承認要求が無い（解決済みか中断済み）')
      if (b.behavior === 'allow') {
        const answers = typeof b.answers === 'object' && b.answers !== null && !Array.isArray(b.answers) ? b.answers : undefined
        pend.finish({ behavior: 'allow', updatedInput: answers ? { ...pend.input, answers } : pend.input }, 'user')
      } else if (b.behavior === 'deny') pend.finish({ behavior: 'deny', message: typeof b.message === 'string' && b.message ? b.message : 'ユーザーが拒否した' }, 'user')
      else throw fail(400, 'bad_behavior', 'behavior は allow か deny')
      return send(res, 200, { ok: true })
    }
  }
  throw fail(404, 'not_found', 'not found')
}

const server = (tls ? (h) => createHttpsServer(tls, h) : createServer)((req, res) => {
  handle(req, res).catch((e) => {
    if (res.headersSent) return res.end()
    const status = e?.status ?? (e?.name === 'LoadError' ? 400 : 500)
    if (status === 500) console.error(e)
    send(res, status, { code: e?.code ?? 'internal', message: status === 500 ? 'サーバー内部の失敗（サーバーのログを見る）' : String(e?.message ?? e) })
  })
})
server.on('connection', (sock) => { if (!remoteOk(sock.remoteAddress)) sock.destroy() })
server.listen(port, host, () => console.log(`listening ${scheme}://${host}:${port}/ (config ${configPath})`))
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { for (const s of sessions.values()) if (!s.ended) { s.input.close(); void Promise.resolve(s.query.return?.()).catch(() => {}) } server.close(); setTimeout(() => process.exit(0), 500).unref() })
