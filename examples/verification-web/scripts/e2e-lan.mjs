#!/usr/bin/env node
/**
 * LAN 公開用オプション（--tls-cert / --tls-key / --auth-file / --allow-cidr）の一巡。
 * 一時の自己署名証明書とパスコードを作り、サーバーを 127.0.0.1 の子 process で起こして確かめ、終わったら止める。
 *   node scripts/e2e-lan.mjs [--port 17731]   （openssl が要る。取得元は空の設定を使うので模擬も実物も呼ばない）
 */
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const port = Number(arg('port', '17731')), port2 = port + 1
const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`) }

const dir = mkdtempSync(join(tmpdir(), 'kvw-lan-'))
const f = (n) => join(dir, n)
const children = []
let code = 0
try {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', f('key.pem'), '-out', f('cert.pem')], { stdio: 'ignore' })
  const ca = readFileSync(f('cert.pem'))
  const pass = randomBytes(18).toString('base64url')
  writeFileSync(f('pass'), pass + '\n', { mode: 0o600 })
  writeFileSync(f('pass-open'), pass + '\n', { mode: 0o644 })
  writeFileSync(f('pass-short'), 'short\n', { mode: 0o600 })
  // umask に左右されないよう、権限は作成後に明示する
  chmodSync(f('pass'), 0o600); chmodSync(f('pass-short'), 0o600); chmodSync(f('pass-open'), 0o644)
  // 取得元は存在しないローカルの版一覧を指す（取得は必ず失敗する。模擬も実物も呼ばない）
  writeFileSync(f('config.json'), JSON.stringify({ sources: [{ id: 't', label: 't', versionListUrl: f('versions.json') }] }))
  const common = ['--config', f('config.json'), '--store', f('store'), '--work', f('work')]
  const tlsArgs = ['--tls-cert', f('cert.pem'), '--tls-key', f('key.pem')]

  // 起動して「listening」か終了のどちらかを待つ
  const start = (args) => new Promise((done) => {
    const child = spawn(process.execPath, [join(root, 'src/server.mjs'), ...common, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(child)
    const r = { child, listening: false, exit: null, err: '', out: '' }
    child.stdout.on('data', (d) => { r.out += d; if (String(d).includes('listening')) { r.listening = true; done(r) } })
    child.stderr.on('data', (d) => { r.err += d })
    child.on('exit', (c) => { r.exit = c; done(r) })
    setTimeout(() => done(r), 8000).unref()
  })
  // 拒否されるはずの起動。誤って起動した時は止めてから返す（後続がポートを使えるように）
  const refused = async (args) => {
    const x = await start(args)
    const listened = x.listening
    if (x.child.exitCode === null && x.child.signalCode === null) { x.child.kill('SIGTERM'); await new Promise((ok) => { x.child.once('exit', ok); setTimeout(ok, 3000).unref() }) }
    return { listening: listened, exit: listened ? null : x.exit, err: x.err, out: x.out }
  }
  const req = (p, method, path, { headers = {}, body } = {}) => new Promise((done) => {
    // servername を空にして、Host ヘッダーを偽装しても証明書の照合先が 127.0.0.1 のままになるようにする
    const q = request({ host: '127.0.0.1', port: p, servername: '', method, path, ca, headers: { ...headers, ...(body !== undefined ? { 'content-length': Buffer.byteLength(body) } : {}) }, timeout: 5000 }, (res) => {
      let b = ''; res.on('data', (c) => { b += c }); res.on('end', () => done({ status: res.statusCode, headers: res.headers, body: b }))
    })
    q.on('timeout', () => q.destroy(new Error('timeout')))
    q.on('error', (e) => done({ error: e.code ?? e.message }))
    q.end(body)
  })

  // ---- 起動の拒否 ----
  let r = await refused(['--host', '0.0.0.0', '--port', String(port)])
  check('起動: loopback 以外で TLS・パスコード無しは拒否', !r.listening && r.exit !== 0 && r.exit !== null && r.err.includes('loopback 以外'), `exit=${r.exit}`)
  r = await refused(['--port', String(port), '--auth-file', f('pass')])
  check('起動: TLS 無しの --auth-file は拒否', !r.listening && r.exit !== 0 && r.exit !== null && r.err.includes('--auth-file'), `exit=${r.exit}`)
  r = await refused(['--port', String(port), ...tlsArgs, '--auth-file', f('pass-open')])
  check('起動: 権限が 600 でないパスコードは拒否', !r.listening && r.exit !== 0 && r.exit !== null && r.err.includes('600'), `exit=${r.exit}`)
  r = await refused(['--port', String(port), ...tlsArgs, '--auth-file', f('pass-short')])
  check('起動: 16 文字未満のパスコードは拒否', !r.listening && r.exit !== 0 && r.exit !== null && r.err.includes('16 文字'), `exit=${r.exit}`)
  r = await refused(['--port', String(port), ...tlsArgs, '--auth-file', f('pass'), '--allow-cidr', '300.1.1.1/8'])
  check('起動: 不正な --allow-cidr は拒否', !r.listening && r.exit !== 0 && r.exit !== null && r.err.includes('--allow-cidr'), `exit=${r.exit}`)

  // ---- TLS + パスコード + 接続元の許可 ----
  const srv = await start(['--port', String(port), ...tlsArgs, '--auth-file', f('pass'), '--allow-cidr', '127.0.0.0/8'])
  check('起動: TLS とパスコードありで https の待ち受け', srv.listening && srv.out.includes(`https://127.0.0.1:${port}/`))
  if (!srv.listening) throw new Error('server が起動しない: ' + srv.err.slice(0, 300))
  const origin = `https://127.0.0.1:${port}`
  const form = (v) => ({ headers: { origin, 'content-type': 'application/x-www-form-urlencoded' }, body: 'passcode=' + encodeURIComponent(v) })
  let a = await req(port, 'GET', '/')
  check('未ログイン: GET / は /login へ 302', a.status === 302 && a.headers.location === '/login', `status=${a.status}`)
  a = await req(port, 'GET', '/api/state')
  check('未ログイン: GET /api/state は 401', a.status === 401, `status=${a.status}`)
  a = await req(port, 'POST', '/api/load', { headers: { origin, 'content-type': 'application/json' }, body: '{}' })
  check('未ログイン: POST /api/load は 401', a.status === 401, `status=${a.status}`)
  a = await req(port, 'GET', '/login')
  check('ログイン画面: 200 で入力欄がある', a.status === 200 && a.body.includes('name="passcode"') || a.status === 200 && a.body.includes('name=passcode'), `status=${a.status}`)
  a = await req(port, 'POST', '/login', { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'passcode=' + pass })
  check('ログイン: Origin 無しの POST は 403', a.status === 403, `status=${a.status}`)
  a = await req(port, 'POST', '/login', { headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ passcode: pass }) })
  check('ログイン: form 以外の content-type は 415', a.status === 415, `status=${a.status}`)
  a = await req(port, 'POST', '/login', form('x'.repeat(24)))
  check('ログイン: 誤ったパスコードは 401', a.status === 401, `status=${a.status}`)
  a = await req(port, 'POST', '/login', form(pass))
  const sc = String(a.headers?.['set-cookie']?.[0] ?? '')
  check('ログイン: 正しいパスコードは 303 と cookie（HttpOnly / Secure / SameSite=Strict）', a.status === 303 && /^kvw_session=[a-f0-9]{64};/.test(sc) && sc.includes('HttpOnly') && sc.includes('Secure') && sc.includes('SameSite=Strict'), `status=${a.status}`)
  const cookie = sc.split(';')[0]
  a = await req(port, 'GET', '/api/state', { headers: { cookie } })
  check('ログイン後: GET /api/state は 200', a.status === 200, `status=${a.status}`)
  a = await req(port, 'GET', '/', { headers: { cookie } })
  check('ログイン後: GET / は 200', a.status === 200, `status=${a.status}`)
  a = await req(port, 'POST', '/api/load', { headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' })
  check('ログイン後: 他 Origin の POST は 403', a.status === 403, `status=${a.status}`)
  a = await req(port, 'POST', '/api/load', { headers: { cookie, 'content-type': 'application/json' }, body: '{}' })
  check('ログイン後: Origin 無しの POST は 403', a.status === 403, `status=${a.status}`)
  a = await req(port, 'GET', '/api/state', { headers: { cookie, host: 'evil.example' } })
  check('ログイン後: Host 偽装は 403', a.status === 403, `status=${a.status} error=${a.error}`)
  a = await req(port, 'GET', '/api/state', { headers: { cookie: 'kvw_session=' + '0'.repeat(64) } })
  check('でたらめな cookie は 401', a.status === 401, `status=${a.status}`)
  // ---- ログイン後に見える内容（ローカルの絶対パスを出さない、経路や取得元を差し替えられない） ----
  const jsonPost = (body) => ({ headers: { cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const leaks = (s) => String(s ?? '').includes(dir) || String(s ?? '').includes('versions.json')
  a = await req(port, 'GET', '/api/state', { headers: { cookie } })
  let stv = null; try { stv = JSON.parse(a.body) } catch {}
  check('ログイン後: /api/state は取得元の場所を出さない', a.status === 200 && stv?.sources?.[0]?.id === 't' && stv.sources[0].url === null && !leaks(a.body), `url=${JSON.stringify(stv?.sources?.[0]?.url)}`)
  a = await req(port, 'POST', '/api/load', jsonPost({ sourceId: 't' }))
  check('ログイン後: 取得の失敗はパスを出さない', a.status >= 400 && a.status < 500 && !leaks(a.body), `status=${a.status}`)
  a = await req(port, 'POST', '/api/load', jsonPost({ sourceId: 't', version: '../../../../etc', versionListUrl: 'file:///etc/passwd', localNodeModules: '/tmp' }))
  check('ログイン後: version に経路をさかのぼる文字列と取得元の差し替えは 4xx で、パスを出さない', a.status >= 400 && a.status < 500 && !leaks(a.body) && !a.body.includes('root:'), `status=${a.status}`)
  a = await req(port, 'POST', '/api/load', jsonPost({ sourceId: 'no-such' }))
  check('ログイン後: 設定に無い取得元は 404', a.status === 404, `status=${a.status}`)
  const nf = []
  for (const p of ['/api/files', '/api/exec', '/src/server.mjs', '/..%2f..%2fetc/passwd']) nf.push((await req(port, 'GET', p, { headers: { cookie } })).status)
  check('ログイン後: 用意していない経路は 404', nf.every((s) => s === 404), `status=${nf.join(',')}`)
  a = await req(port, 'POST', '/logout', { headers: { cookie, origin } })
  check('ログアウト: 303', a.status === 303, `status=${a.status}`)
  a = await req(port, 'GET', '/api/state', { headers: { cookie } })
  check('ログアウト後: 同じ cookie は 401', a.status === 401, `status=${a.status}`)
  const st = []
  for (let i = 0; i < 5; i++) st.push((await req(port, 'POST', '/login', form('y'.repeat(24)))).status)
  a = await req(port, 'POST', '/login', form(pass))
  check('ログイン: 失敗が 1 分に 5 回を超えると 429（正しいパスコードでも）', st.slice(0, 4).every((s) => s === 401) && st[4] === 429 && a.status === 429, `失敗の応答=${st.join(',')} 直後の正しい入力=${a.status}`)
  check('ログ: パスコードを書かない', !srv.err.includes(pass) && !srv.out.includes(pass) && srv.err.includes('[login] 失敗'))

  // ---- 接続元が許可外 ----
  const srv2 = await start(['--port', String(port2), ...tlsArgs, '--auth-file', f('pass'), '--allow-cidr', '10.0.0.0/8'])
  if (!srv2.listening) throw new Error('server2 が起動しない: ' + srv2.err.slice(0, 300))
  a = await req(port2, 'GET', '/login')
  check('接続元: --allow-cidr の外からは応答せず切断', a.status === undefined && a.error !== undefined, `error=${a.error} status=${a.status}`)

  // ---- 既定（loopback、認証なし）の動作は変えない ----
  const port3 = port + 2
  const srv3 = await start(['--port', String(port3)])
  check('loopback: オプション無しは http の待ち受け', srv3.listening && srv3.out.includes(`http://127.0.0.1:${port3}/`))
  if (srv3.listening) {
    const r3 = await fetch(`http://127.0.0.1:${port3}/api/state`)
    const b3 = await r3.json().catch(() => null)
    check('loopback: ログイン無しで /api/state が 200、取得元の場所は従来どおり出る', r3.status === 200 && String(b3?.sources?.[0]?.url ?? '').includes('versions.json'), `status=${r3.status}`)
    const r4 = await fetch(`http://127.0.0.1:${port3}/api/state`, { headers: { origin: 'http://evil.example' } })
    check('loopback: 他 Origin は 403', r4.status === 403, `status=${r4.status}`)
    const r5 = await fetch(`http://127.0.0.1:${port3}/login`)
    check('loopback: /login は無い（404）', r5.status === 404, `status=${r5.status}`)
  }
} catch (e) {
  console.error('ERROR', e?.message ?? e)
  code = 1
} finally {
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM')
  rmSync(dir, { recursive: true, force: true })
}
const ng = results.filter((r) => !r.ok).length
console.log(`\n${results.length - ng}/${results.length} passed`)
process.exit(code || (ng ? 1 : 0))
