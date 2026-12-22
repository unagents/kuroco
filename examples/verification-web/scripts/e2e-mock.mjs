#!/usr/bin/env node
/**
 * 模擬 CLI を使った API の一巡（画面が呼ぶのと同じ /api を叩く）。サーバーを子 process で起こし、終わったら止める。
 *   node scripts/e2e-mock.mjs --config <config.json> --source <sourceId> [--port 17722] [--say-ask ask] [--say-hold hold]
 * 候補ごとの模擬の発言（承認を出す発言、返事を止める発言）は引数で渡す。無い項目は「未実施」と出す。
 */
import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const port = arg('port', '17722'), base = `http://127.0.0.1:${port}`
const sourceId = arg('source'), sayAsk = arg('say-ask'), sayHold = arg('say-hold')
const verbose = process.argv.includes('--verbose')
const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`) }
const skip = (name, why) => console.log(`SKIP ${name} — ${why}`)

const child = spawn(process.execPath, [join(root, 'src/server.mjs'), '--port', port, '--config', resolve(arg('config')), '--store', join(root, '.local/e2e-store')], { stdio: ['ignore', 'pipe', 'inherit'] })
await new Promise((ok, ng) => { child.stdout.on('data', (d) => { if (String(d).includes('listening')) ok() }); child.on('exit', (c) => ng(new Error(`server exit ${c}`))); setTimeout(() => ng(new Error('server start timeout')), 10000) })

const post = async (p, body) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) } }
function listen(id) {
  const events = [], waiters = []
  const ac = new AbortController()
  ;(async () => {
    const r = await fetch(`${base}/api/sessions/${id}/events`, { signal: ac.signal })
    let buf = ''
    for await (const c of r.body) {
      buf += Buffer.from(c).toString('utf8')
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const d = buf.slice(0, i).split('\n').find((l) => l.startsWith('data: ')); buf = buf.slice(i + 2)
        if (!d) continue
        const e = JSON.parse(d.slice(6)); events.push(e)
        if (verbose) console.log('   ev', e.type, e.message ? `${e.message.kind}:${e.message.type ?? ''}` : '')
        for (const w of waiters.splice(0)) w()
      }
    }
  })().catch(() => {})
  const wait = async (pred, ms = 8000) => { const end = Date.now() + ms; let from = 0; for (;;) { for (; from < events.length; from++) if (pred(events[from])) return events[from]; if (Date.now() > end) return null; await Promise.race([new Promise((r) => waiters.push(r)), new Promise((r) => setTimeout(r, 200))]) } }
  return { events, wait, stop: () => ac.abort() }
}
const isResult = (t) => (e) => e.type === 'message' && e.message.kind === 'result' && (!t || e.message.type === t)
const nthResult = (n) => { let c = 0; return (e) => isResult()(e) && ++c === n }
async function open(extra = {}) { const r = await post('/api/sessions', { agent, ...extra }); if (r.status !== 200) throw new Error(`session: ${JSON.stringify(r.body)}`); return { id: r.body.id, ...listen(r.body.id) } }
const kinds = (s) => s.events.map((e) => (e.type === 'message' ? `${e.message.kind}${e.message.type ? ':' + e.message.type : ''}` : `<${e.type}>`)).join(' ')

let agent = null, code = 0
try {
  // 取得: 不整合 → 失敗表示、正しい取得 → 版と SHA-256
  const bad = await post('/api/load', { sourceId, expectedDigest: '0'.repeat(64) })
  check('load: 期待 SHA-256 が違うと失敗を返す', bad.status === 400 && bad.body.last?.ok === false && bad.body.last.code === 'digest_mismatch', `code=${bad.body.last?.code}`)
  const none = await post('/api/load', { sourceId: 'no-such' })
  check('load: 設定に無い取得元は 404', none.status === 404)
  const ld = await post('/api/load', { sourceId })
  check('load: 取得・検証・展開', ld.status === 200 && ld.body.last?.ok === true && /^[0-9a-f]{64}$/.test(ld.body.last.info.sha256), ld.body.last?.ok ? `版=${ld.body.last.info.version} sha=${ld.body.last.info.sha256.slice(0, 12)}…` : JSON.stringify(ld.body.last))
  agent = ld.body.last?.info?.agent
  const st = await (await fetch(base + '/api/state')).json()
  const ag = st.agents.find((a) => a.agent === agent)
  check('state: listAgents / listModels / 既定モデル', !!ag && ag.models.length > 0 && ag.models.includes(ag.defaultModel), ag ? `models=${ag.models.length} 件` : '')
  const nm = await post('/api/sessions', { agent, model: 'no-such-model' })
  check('getModel: manifest に無いモデルは model_not_found', nm.status === 400 && nm.body.code === 'model_not_found', `code=${nm.body.code}`)
  const bh = await fetch(base + '/api/state', { headers: { origin: 'http://evil.example' } })
  check('他 Origin からの要求は 403', bh.status === 403)

  // 開始・受信・継続入力・終了
  let s = await open()
  await post(`/api/sessions/${s.id}/input`, { text: 'hello' })
  const r1 = await s.wait(nthResult(1))
  check('chat: 開始 → message 受信 → result', r1?.message.type === 'success', kinds(s))
  const sid = r1?.message.sessionId
  check('chat: 全 message に sessionId', !!sid && s.events.filter((e) => e.type === 'message').every((e) => typeof e.message.sessionId === 'string' && e.message.sessionId), `sessionId あり=${!!sid}`)
  await post(`/api/sessions/${s.id}/input`, { text: 'second' })
  const r2 = await s.wait(nthResult(2))
  check('chat: 開いた入力ストリームへの継続入力 → 2 回目の result（同じ sessionId）', r2?.message.type === 'success' && r2.message.sessionId === sid)
  await post(`/api/sessions/${s.id}/close`, {})
  const end = await s.wait((e) => e.type === 'end', 8000)
  check('chat: 入力を閉じる → ストリーム終端', !!end)
  const late = await post(`/api/sessions/${s.id}/input`, { text: 'x' })
  check('chat: 終了後の入力は 409', late.status === 409)
  s.stop()

  // resume
  if (sid) {
    s = await open({ resume: sid })
    await post(`/api/sessions/${s.id}/input`, { text: 'again' })
    const rr = await s.wait(nthResult(1))
    check('resume: 既存 sessionId で作り直す → 同じ sessionId の result', rr?.message.type === 'success' && rr.message.sessionId === sid, `一致=${rr?.message.sessionId === sid}`)
    await post(`/api/sessions/${s.id}/close`, {}); await s.wait((e) => e.type === 'end'); s.stop()
  }

  // 承認 / 拒否
  if (sayAsk) {
    for (const behavior of ['allow', 'deny']) {
      s = await open()
      await post(`/api/sessions/${s.id}/input`, { text: sayAsk })
      const pe = await s.wait((e) => e.type === 'permission')
      check(`canUseTool: 承認要求が画面向けに届く（${behavior}）`, !!pe, pe ? `tool=${pe.toolName}` : kinds(s))
      if (pe) {
        const pr = await post(`/api/sessions/${s.id}/permission`, { requestId: pe.requestId, behavior })
        const rs = await s.wait((e) => e.type === 'permission_resolved')
        check(`canUseTool: ${behavior} を返せる`, pr.status === 200 && rs?.behavior === behavior && rs.by === 'user')
        const again = await post(`/api/sessions/${s.id}/permission`, { requestId: pe.requestId, behavior })
        check(`canUseTool: 解決済みの要求への再送は 404（${behavior}）`, again.status === 404)
        const after = await s.wait(isResult(), 4000)
        console.log(`   （${behavior} 後の流れ: ${kinds(s)}${after ? '' : ' / result は 4 秒以内に来ない'}）`)
      }
      await post(`/api/sessions/${s.id}/close`, {}); await s.wait((e) => e.type === 'end', 6000); s.stop()
    }
  } else skip('canUseTool', '--say-ask が無い')

  // 質問（AskUserQuestion）への応答
  const sayQuestion = arg('say-question')
  if (sayQuestion) {
    s = await open()
    await post(`/api/sessions/${s.id}/input`, { text: sayQuestion })
    const pe = await s.wait((e) => e.type === 'permission')
    check('canUseTool: 質問が画面向けに届く', pe?.question === true && Array.isArray(pe.input?.questions), pe ? `tool=${pe.toolName}` : kinds(s))
    if (pe) {
      const q0 = pe.input.questions[0]
      const pr = await post(`/api/sessions/${s.id}/permission`, { requestId: pe.requestId, behavior: 'allow', answers: { [q0.question]: q0.options[1].label } })
      const rq = await s.wait(isResult(), 6000)
      const texts = s.events.filter((e) => e.type === 'message' && typeof e.message.text === 'string').map((e) => e.message.text)
      check('canUseTool: 質問への回答が実行側へ届く', pr.status === 200 && !!rq && texts.some((t) => t.includes('answers=') && t.includes(q0.options[1].label)), `result=${rq?.message.type} text=${texts.at(-1) ?? ''}`)
    }
    await post(`/api/sessions/${s.id}/close`, {}); await s.wait((e) => e.type === 'end', 6000); s.stop()
  } else skip('canUseTool の質問', '--say-question が無い')

  // 中断 → 同じセッションで続行
  if (sayHold) {
    s = await open()
    await post(`/api/sessions/${s.id}/input`, { text: sayHold })
    await new Promise((r) => setTimeout(r, 1200))
    check('abort: 止まっている間は result が無い', !s.events.some(isResult()))
    const ab = await post(`/api/sessions/${s.id}/abort`, {})
    const ri = await s.wait(isResult(), 8000)
    check('abort: 中断 → result:interrupted', ab.status === 200 && ri?.message.type === 'interrupted', `result=${ri?.message.type}`)
    await post(`/api/sessions/${s.id}/input`, { text: 'after-abort' })
    const ra = await s.wait(nthResult(2), 8000)
    check('abort: 中断後に同じインスタンスで次の入力 → result', ra?.message.type === 'success', `result=${ra?.message.type} / ${kinds(s)}`)
    await post(`/api/sessions/${s.id}/close`, {}); await s.wait((e) => e.type === 'end', 6000); s.stop()
  } else skip('abort', '--say-hold が無い')
} catch (e) {
  console.log('ERROR', e?.stack ?? e); code = 1
} finally {
  child.kill('SIGTERM')
}
const ng = results.filter((r) => !r.ok).length
console.log(`\n${results.length - ng}/${results.length} passed`)
process.exit(code || (ng ? 1 : 0))
