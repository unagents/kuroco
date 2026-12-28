/**
 * 認証の共通画面（ui://kuroco/auth）。Plugin ごとの HTML は無く、この 1 枚が宣言（AuthSchema）と対話要求から画面を組み立てる。
 * - 外部の script・style・通信先を持たない。Host との会話は postMessage の JSON-RPC（MCP Apps）だけ。
 * - 受け取った文字列は textContent でだけ表示する（HTML として解釈しない）。
 * - 秘密の入力は type=password で受け、app 専用の tool の引数でだけ送る。画面の描き直しで破棄する。
 */
export const AUTH_APP_HTML = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kuroco authentication</title>
<style>
body { font: 14px/1.5 system-ui, sans-serif; margin: 12px; color: #1a1a1a; background: transparent; }
@media (prefers-color-scheme: dark) { body { color: #eee; } }
h2 { font-size: 15px; margin: 12px 0 4px; }
section { border: 1px solid #8884; border-radius: 6px; padding: 8px 10px; margin: 8px 0; }
label { display: block; margin: 6px 0 2px; }
input[type=text], input[type=password], input[type=number] { width: 100%; box-sizing: border-box; padding: 4px 6px; }
button { margin: 8px 6px 0 0; padding: 4px 10px; }
.state { font-size: 12px; opacity: .8; }
.code { font: 20px/1.4 ui-monospace, monospace; letter-spacing: 2px; }
.err { color: #c0392b; }
</style>
</head>
<body>
<div id="root">...</div>
<script>
(function () {
  'use strict'
  var T = { status: 'kuroco_auth_status', start: 'kuroco_auth_start', respond: 'kuroco_auth_respond', cancel: 'kuroco_auth_cancel' }
  // 表示用の値は結果の _meta のこの key にだけ載る（content / structuredContent は model 向けの通常応答）
  var K = 'kuroco/auth/view'
  var root = document.getElementById('root')
  var seq = 0
  var waiting = {}
  // 試行の途中（開始の応答待ち・対話の画面・対話への応答待ち）の間は true。この間は Host からの一覧の通知で画面を描き直さない
  var busy = false
  // 親（Host または Sandbox proxy）の origin。取れる時は送り先と受信元をこの origin に限る。
  // 取れない時（親が opaque origin、ancestorOrigins の無い環境）だけ '*' で送り、受信は ev.source と JSON-RPC の id の相関で限る
  var parentOrigin = (function () {
    try { var a = window.location.ancestorOrigins; if (a && a.length > 0 && a[0] && a[0] !== 'null') return String(a[0]) } catch (e) {}
    return null
  })()
  function post(msg) { window.parent.postMessage(msg, parentOrigin || '*') }
  function request(method, params) {
    return new Promise(function (resolve, reject) {
      var id = ++seq
      waiting[id] = { resolve: resolve, reject: reject }
      post({ jsonrpc: '2.0', id: id, method: method, params: params })
    })
  }
  window.addEventListener('message', function (ev) {
    if (ev.source !== window.parent) return
    if (parentOrigin && ev.origin !== parentOrigin) return
    var m = ev.data
    if (!m || m.jsonrpc !== '2.0') return
    if (m.method === undefined && m.id !== undefined && waiting[m.id]) {
      var w = waiting[m.id]
      delete waiting[m.id]
      if (m.error) w.reject(new Error('host error')); else w.resolve(m.result)
      return
    }
    if (!busy && m.method === 'ui/notifications/tool-result' && m.params && m.params._meta && m.params._meta[K] && m.params._meta[K].agents) showList(m.params._meta[K])
  })
  function call(name, args) {
    return request('tools/call', { name: name, arguments: args }).then(function (r) { return (r && r._meta && r._meta[K]) || {} })
  }
  function el(tag, text, cls) {
    var e = document.createElement(tag)
    if (text !== undefined) e.textContent = String(text)
    if (cls) e.className = cls
    return e
  }
  function button(text, fn) { var b = el('button', text); b.type = 'button'; b.addEventListener('click', fn); return b }
  function clear() { while (root.firstChild) root.removeChild(root.firstChild) }
  function showError(e) { busy = false; clear(); root.appendChild(el('p', (e && e.code ? e.code + ': ' : '') + ((e && e.message) || 'failed'), 'err')); root.appendChild(button('戻る', reload)) }
  function reload() { call(T.status, {}).then(showList, showError) }

  function fieldsForm(fields, submitLabel, onSubmit) {
    var form = el('form')
    var inputs = []
    fields.forEach(function (f) {
      var l = el('label', f.label + (f.required ? ' *' : ''))
      var i = document.createElement('input')
      i.type = f.type === 'boolean' ? 'checkbox' : f.type === 'number' ? 'number' : f.secret ? 'password' : 'text'
      i.autocomplete = 'off'
      if (f.required && f.type !== 'boolean') i.required = true
      form.appendChild(l); form.appendChild(i)
      if (f.description) form.appendChild(el('div', f.description, 'state'))
      inputs.push({ f: f, i: i })
    })
    var b = el('button', submitLabel); b.type = 'submit'
    form.appendChild(b)
    form.addEventListener('submit', function (ev) {
      ev.preventDefault()
      var values = {}
      inputs.forEach(function (x) {
        if (x.f.type === 'boolean') values[x.f.key] = x.i.checked
        else if (x.i.value !== '') values[x.f.key] = x.f.type === 'number' ? Number(x.i.value) : x.i.value
      })
      onSubmit(values)
    })
    return form
  }

  function showList(data) {
    busy = false
    clear()
    var agents = data.agents || []
    if (agents.length === 0) root.appendChild(el('p', '登録済みのエージェントはありません'))
    agents.forEach(function (a) {
      var s = el('section')
      s.appendChild(el('h2', a.name))
      var st = a.status || {}
      s.appendChild(el('div', a.error ? a.error.code : (st.state || '') + (st.expiresAt ? ' (' + st.expiresAt + ')' : '') + (st.detail ? ' ' + st.detail : ''), a.error ? 'err' : 'state'))
      var methods = (a.schema && a.schema.methods) || []
      methods.forEach(function (m) {
        if (m.type === 'form') {
          s.appendChild(el('div', m.label))
          s.appendChild(fieldsForm(m.fields || [], '保存', function (values) { begin({ agent: a.name, method: m.id, values: values }) }))
        } else {
          s.appendChild(button(m.label, function () { begin({ agent: a.name, method: m.id }) }))
        }
      })
      root.appendChild(s)
    })
  }
  function begin(args) { busy = true; clear(); root.appendChild(el('p', '...')); call(T.start, args).then(step, showError) }
  function answer(v, response) {
    clear(); root.appendChild(el('p', '...'))
    // 応答の後（承認待ちなど）も取り消せる。結末は応答側の結果で表示する
    root.appendChild(button('取消', function () { call(T.cancel, { attemptId: v.attemptId }).then(function () {}, function () {}) }))
    call(T.respond, { attemptId: v.attemptId, requestId: v.requestId, response: response }).then(function (n) {
      // 契約に合わない応答は試行を止めない。同じ要求へ答え直す
      if (n.error && n.state === undefined) { step(v); root.insertBefore(el('p', n.error.code, 'err'), root.firstChild) } else step(n)
    }, showError)
  }
  function step(v) {
    busy = v.state === 'interaction'
    clear()
    if (v.state === 'done') { root.appendChild(el('p', v.agent + ': ' + v.status.state)); root.appendChild(button('戻る', reload)); return }
    if (v.state !== 'interaction') { showError(v.error); return }
    var q = v.request
    var s = el('section')
    s.appendChild(el('h2', v.agent))
    if (q.kind === 'openLink') {
      s.appendChild(el('div', 'ブラウザで承認ページを開きます'))
      s.appendChild(el('div', q.url, 'state'))
      s.appendChild(button('開く', function () {
        request('ui/open-link', { url: q.url }).then(function () { answer(v, { kind: 'openLink', opened: true }) }, function () { answer(v, { kind: 'openLink', opened: false }) })
      }))
      s.appendChild(button('開けない', function () { answer(v, { kind: 'openLink', opened: false }) }))
    } else if (q.kind === 'callback') {
      s.appendChild(el('div', '承認の完了を待っています。承認に使うブラウザは、この実行先と同じ端末ですか'))
      s.appendChild(button('同じ端末', function () { answer(v, { kind: 'callback', reachable: true }) }))
      s.appendChild(button('別の端末（code を入力する）', function () { answer(v, { kind: 'callback', reachable: false }) }))
    } else if (q.kind === 'code') {
      s.appendChild(fieldsForm([{ key: 'code', label: q.label || '認可 code', type: 'string', required: true, secret: true }], '送信', function (values) { answer(v, { kind: 'code', code: values.code }) }))
    } else if (q.kind === 'deviceCode') {
      s.appendChild(el('div', '次の code を確認先で入力してください'))
      s.appendChild(el('div', q.userCode, 'code'))
      s.appendChild(el('div', q.verificationUri, 'state'))
      s.appendChild(button('確認先を開く', function () { request('ui/open-link', { url: q.verificationUriComplete || q.verificationUri }).then(function () {}, function () {}) }))
      s.appendChild(button('入力した', function () { answer(v, { kind: 'deviceCode', shown: true }) }))
    } else if (q.kind === 'secret') {
      s.appendChild(fieldsForm(q.fields || [], '送信', function (values) { answer(v, { kind: 'secret', values: values }) }))
    }
    s.appendChild(button('取消', function () { clear(); call(T.cancel, { attemptId: v.attemptId }).then(step, showError) }))
    root.appendChild(s)
  }

  request('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'kuroco-auth', version: '1' }, appCapabilities: {} })
    .then(function () { post({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }); reload() }, showError)
})()
</script>
</body>
</html>
`
