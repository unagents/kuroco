// 検証 Web の画面側。サーバーの /api だけを呼ぶ。受け取った値は全て textContent で出す。
const $ = (id) => document.getElementById(id)
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); for (const k of kids) e.append(k); return e }
async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const j = await r.json().catch(() => ({}))
  return { ok: r.ok, body: j }
}
const short = (s, n = 12) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + '…' : s ?? '-')

let state = { sources: [], agents: [] }
let session = null // { id, es, ended }
let lastSessionId = null

function renderSources() {
  const tb = $('sources'); tb.replaceChildren()
  for (const s of state.sources) {
    const build = s.build ? el('div', {}, el('code', { textContent: s.build.commit ?? '(commit 不明)' }), s.build.dirty ? el('span', { className: 'err', textContent: ' 未コミットの変更あり' }) : '', el('div', { className: 'muted', textContent: s.build.packedAt ? `梱包 ${s.build.packedAt}` : '' })) : el('span', { className: 'muted', textContent: '-' })
    let result
    if (!s.last) result = el('span', { className: 'muted', textContent: '未取得' })
    else if (!s.last.ok) result = el('div', { className: 'err', textContent: `失敗 [${s.last.code}] ${s.last.message}（${s.last.at}）` })
    else { const i = s.last.info; result = el('div', {}, el('div', { className: 'ok', textContent: `取得済み agent=${i.agent} 版=${i.version}（${i.target.os}/${i.target.cpu}）` }), el('div', {}, 'SHA-256 ', el('code', { textContent: i.sha256 })), el('div', { className: 'muted', textContent: `archive=${i.archive} entry=${i.entry} 既定モデル=${i.defaultModel}${i.localNodeModules ? '（依存はローカルの node_modules から解決）' : ''} ${s.last.at}` })) }
    const digest = el('input', { type: 'text', placeholder: '期待する SHA-256（任意）' })
    const btn = el('button', { textContent: '取得（load）' })
    btn.onclick = async () => { btn.disabled = true; await api('/api/load', { sourceId: s.id, ...(digest.value.trim() ? { expectedDigest: digest.value.trim() } : {}) }); await refresh() }
    tb.append(el('tr', {}, el('td', {}, el('div', { textContent: s.label }), el('div', { className: 'mono muted', textContent: s.url ?? '（取得元は非表示）' })), el('td', {}, build), el('td', {}, result), el('td', {}, digest, btn)))
  }
}
function renderAgents() {
  const a = $('agent'), prev = a.value
  a.replaceChildren(...state.agents.map((x) => el('option', { value: x.agent, textContent: x.agent })))
  if (state.agents.some((x) => x.agent === prev)) a.value = prev
  renderModels()
}
function renderModels() {
  const ag = state.agents.find((x) => x.agent === $('agent').value)
  $('model').replaceChildren(...(ag?.models ?? []).map((m) => el('option', { value: m, textContent: m === ag.defaultModel ? `${m}（既定）` : m, selected: m === ag.defaultModel })))
  $('agentInfo').textContent = ag ? `版 ${ag.version} / SHA-256 ${short(ag.sha256)} / 既定 ${ag.defaultModel}` : 'ロード済みのエージェントが無い。先に取得する'
  $('btnNew').disabled = !ag
  $('btnResume').disabled = !ag || !lastSessionId
}
async function refresh() {
  const r = await api('/api/state')
  if (!r.ok) return
  state = r.body
  $('host').textContent = `${state.host.platform}/${state.host.arch}/${state.host.runtime}`
  renderSources(); renderAgents()
}

function line(cls, text) { const log = $('log'); const d = el('div', { className: cls, textContent: text }); log.append(d); log.scrollTop = log.scrollHeight }
function setStatus(t) { $('status').textContent = t }
function setButtons() {
  const live = !!session && !session.ended
  $('btnSend').disabled = !live; $('btnAbort').disabled = !live; $('btnClose').disabled = !live
  $('btnResume').disabled = !lastSessionId || !state.agents.length
}
function describe(m) {
  if ($('raw').checked) return JSON.stringify(m)
  const { kind, type, sessionId, ...rest } = m
  const body = typeof rest.text === 'string' && Object.keys(rest).length === 1 ? rest.text : Object.keys(rest).length ? JSON.stringify(rest) : ''
  return `[${kind}${type ? ':' + type : ''}] ${body}`
}

function permissionCard(ev) {
  const card = el('div', { className: 'perm', id: `perm-${ev.requestId}` })
  card.append(el('div', {}, el('b', { textContent: ev.question ? '質問（canUseTool）: ' : '承認要求（canUseTool）: ' }), el('code', { textContent: ev.toolName })))
  card.append(el('div', { className: 'mono', textContent: JSON.stringify(ev.input) }))
  const answer = async (body) => { const r = await api(`/api/sessions/${session.id}/permission`, { requestId: ev.requestId, ...body }); if (!r.ok) line('k-error', `承認の送信に失敗 [${r.body.code}] ${r.body.message}`) }
  const fields = []
  if (ev.question) {
    for (const q of ev.input.questions) {
      const name = `q-${ev.requestId}-${fields.length}`
      const box = el('div', {}, el('div', { textContent: `${q.header ? `[${q.header}] ` : ''}${q.question ?? ''}` }))
      for (const o of q.options ?? []) box.append(el('label', {}, el('input', { type: q.multiSelect ? 'checkbox' : 'radio', name, value: o.label ?? '' }), ` ${o.label ?? ''}${o.description ? ` — ${o.description}` : ''} `))
      const free = el('input', { type: 'text', placeholder: '自由入力（選択より優先）' })
      box.append(el('div', {}, free)); card.append(box)
      fields.push({ q, name, free })
    }
  }
  const reason = el('input', { type: 'text', placeholder: '拒否の理由（任意）' })
  const allow = el('button', { textContent: ev.question ? '回答して承認' : '承認' })
  allow.onclick = () => {
    if (!ev.question) return answer({ behavior: 'allow' })
    const answers = {}
    for (const f of fields) { const picked = [...card.querySelectorAll(`input[name="${f.name}"]:checked`)].map((x) => x.value); answers[f.q.question ?? ''] = f.free.value.trim() || (f.q.multiSelect ? picked : picked[0] ?? '') }
    return answer({ behavior: 'allow', answers })
  }
  const deny = el('button', { textContent: '拒否' })
  deny.onclick = () => answer({ behavior: 'deny', message: reason.value.trim() })
  card.append(el('div', { className: 'row' }, allow, deny, reason))
  $('perms').append(card)
}

function onEvent(ev) {
  if (ev.type === 'opened') line('k-sys', `— セッション開始 agent=${ev.agent} model=${ev.model}${ev.resume ? ` resume=${ev.resume}` : ''}${ev.requestedSessionId ? ` sessionId=${ev.requestedSessionId}` : ''}`)
  else if (ev.type === 'input') { line('k-input', `> ${ev.text}`); setStatus('実行中') }
  else if (ev.type === 'message') {
    const m = ev.message
    if (m.sessionId) { lastSessionId = m.sessionId; $('sid').textContent = m.sessionId }
    line(m.kind === 'result' ? 'k-result' : '', describe(m))
    if (m.kind === 'result') { $('lastResult').textContent = m.type; setStatus('入力待ち（セッションは開いている）') }
  } else if (ev.type === 'permission') { permissionCard(ev); setStatus('承認待ち') }
  else if (ev.type === 'permission_resolved') { document.getElementById(`perm-${ev.requestId}`)?.remove(); line('k-sys', `— 承認要求を解決: ${ev.behavior}（${ev.by}）`) }
  else if (ev.type === 'abort_requested') line('k-sys', '— 中断を要求（abort）')
  else if (ev.type === 'close_requested') line('k-sys', '— 終了を要求（入力ストリームを閉じた）')
  else if (ev.type === 'error') line('k-error', `エラー${ev.code ? ` [${ev.code}]` : ''}: ${ev.message}`)
  else if (ev.type === 'end') { line('k-sys', `— ストリーム終端（セッション終了）sessionId=${ev.sessionId ?? '-'}`); session.ended = true; session.es.close(); $('perms').replaceChildren(); setStatus('終了'); }
  setButtons()
}

async function start(resume) {
  if (session && !session.ended) { await api(`/api/sessions/${session.id}/close`, {}); session.es.close(); session.ended = true }
  $('perms').replaceChildren()
  const r = await api('/api/sessions', { agent: $('agent').value, model: $('model').value, permissionMode: $('permissionMode').value, resume: resume ?? $('resume').value.trim(), sessionId: resume ? '' : $('newSessionId').value.trim() })
  if (!r.ok) { line('k-error', `セッションを作れない [${r.body.code}] ${r.body.message}`); return }
  if (!resume && !$('resume').value.trim()) { $('log').replaceChildren(); $('sid').textContent = '-'; $('lastResult').textContent = '-' }
  const es = new EventSource(`/api/sessions/${r.body.id}/events`)
  session = { id: r.body.id, es, ended: false }
  es.onmessage = (m) => onEvent(JSON.parse(m.data))
  setStatus('入力待ち（セッションは開いている）'); setButtons()
}
async function sendText() {
  const t = $('text').value
  if (!t.trim() || !session || session.ended) return
  const r = await api(`/api/sessions/${session.id}/input`, { text: t })
  if (r.ok) $('text').value = ''; else line('k-error', `送信に失敗 [${r.body.code}] ${r.body.message}`)
}

$('agent').onchange = renderModels
$('btnNew').onclick = () => start()
$('btnResume').onclick = () => start(lastSessionId)
$('btnSend').onclick = sendText
$('text').onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) sendText() }
$('btnAbort').onclick = async () => { const r = await api(`/api/sessions/${session.id}/abort`, {}); if (!r.ok) line('k-error', `中断に失敗 [${r.body.code}] ${r.body.message}`) }
$('btnClose').onclick = () => api(`/api/sessions/${session.id}/close`, {})
refresh()
