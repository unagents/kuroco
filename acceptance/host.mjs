// 受入用のホスト。Node でも Bun 単体実行ファイルでも同じこのファイルを使う。
// 候補アーカイブから入れた @kuroco/runtime だけを import し、repo のソースは参照しない。
// ここで確かめるのは旧 API（createKuroco）。公開入口（@kuroco/runtime）からは外したので、保全先の legacy.js を直接 import する。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createKuroco } from './node_modules/@kuroco/runtime/dist/src/legacy.js'

const cfg = JSON.parse(process.env.KUROCO_ACCEPT ?? '{}')
const ca = readFileSync(cfg.caFile, 'utf8')
const origin = new URL(cfg.versionListUrl).origin
const source = { versionListUrl: cfg.versionListUrl }
const T = cfg.target
const store = cfg.storeDir
const bun = globalThis.Bun

console.log(JSON.stringify({
  runtime: bun ? `bun ${bun.version}` : `node ${process.versions.node}`,
  execPath: process.execPath,
  main: bun ? bun.main : process.argv[1],
  cwd: process.cwd(),
  storeDir: store,
}))

let failed = 0
let total = 0
function check(name, ok, detail) {
  total++
  if (!ok) failed++
  console.log(JSON.stringify({ check: name, ok: !!ok, detail }))
}
const loads = () => [...(globalThis.__kurocoLoads ??= [])]
// 時限: start とイベントの読み切りが終わらない時は、hang せずに例外にして検査の不合格にする
// 値は run.mjs が環境変数を検証して KUROCO_ACCEPT 経由で渡す。ここでも同じ規則（1 以上 2147483647 以下の整数）で確かめ、外れた値は既定に戻さず失敗で終わる
const ms = (v, def, name) => {
  if (v === undefined) return def
  if (!Number.isInteger(v) || v <= 0 || v > 2147483647) {
    console.error(`FAILED: KUROCO_ACCEPT の ${name} は 1 以上 2147483647 以下の整数（ms）で指定する（指定された値: ${JSON.stringify(v)}）`)
    process.exit(1)
  }
  return v
}
const STEP_MS = ms(cfg.stepTimeoutMs, 10000, 'stepTimeoutMs')
// 「まだ待機中」を確かめる窓。別の依頼の interrupt が遅れて巻き込む場合を拾える長さにする（根拠は acceptance/README.md）
const PENDING_MS = ms(cfg.pendingWindowMs, 500, 'pendingWindowMs')
const within = (p, what, ms = STEP_MS) => {
  let t
  const limit = new Promise((_, no) => { t = setTimeout(() => no(new Error(`timeout: ${what} did not settle within ${ms} ms`)), ms) })
  return Promise.race([p, limit]).finally(() => clearTimeout(t))
}
const start = (agent, r) => within(Promise.resolve().then(() => agent.start(r)), `start ${r.requestId}`)
const collect = (h) => within((async () => { const out = []; for await (const e of h.events) out.push(e); return out })(), 'reading events to the end')
const texts = (evs) => evs.filter((e) => e.type === 'output').map((e) => e.text)
const term = (evs) => {
  const t = evs.filter((e) => e.type === 'terminal')
  return t.length === 1 && evs.at(-1) === t[0] ? t[0] : undefined
}
const seqOk = (evs, id) => evs.every((e, i) => e.requestId === id && e.seq === i)
const errOf = async (p) => { try { await p; return 'no error' } catch (e) { return `${e?.category}/${e?.code}` } }
const req = (requestId, input, extra = {}) => ({ requestId, mode: 'chat', modelId: 'syn-small', input, ...extra })
const hostDeps = { log: () => {} }
// 非同期に始まった import が入口を評価し終えるのを待つ（同期の直後では、差し込まれた import を検知できない）
// 固定の待ちではなく、ロードの記録が呼び出し時点から増えるまで上限つきで見張る。増えたらすぐ戻り、増えなければ上限まで待つ
const QUIET_MS = ms(cfg.quietMs, 2000, 'quietMs')
const settle = async () => {
  const base = loads().length
  const end = Date.now() + QUIET_MS
  while (loads().length === base && Date.now() < end) await new Promise((ok) => setTimeout(ok, 20))
}

try {
  const kuroco = createKuroco({
    store: { dir: store, limits: { maxVersionListBytes: 65536, maxArchiveBytes: 1 << 20, maxExtractedBytes: 1 << 20, maxEntries: 100 } },
    resolveSourceAccess: (url) => (url.startsWith(`${origin}/`) ? { allowed: true, ca } : { allowed: false }),
    log: () => {},
  })
  check('createKuroco: no store write, no plugin code', !existsSync(store) && loads().length === 0, { storeExists: existsSync(store), loads: loads() })

  const av = await kuroco.inspectSource(source)
  check('inspectSource: metadata of 2 versions, nothing stored, no plugin code',
    av.map((x) => x.version).join() === '1.0.0,2.0.0' && !existsSync(store) && loads().length === 0,
    { versions: av.map((x) => `${x.version}:${x.pluginIds.join('+')}`), storeExists: existsSync(store), loads: loads() })

  const p1 = await kuroco.preparePlugin({ source, version: '1.0.0', target: T })
  const p2 = await kuroco.preparePlugin({ source, version: '2.0.0', target: T, expectedDigest: cfg.shas['2.0.0'] })
  check('preparePlugin: 2 versions prepared, digests match, no plugin code',
    p1.info.sha256 === cfg.shas['1.0.0'] && p2.info.sha256 === cfg.shas['2.0.0'] && loads().length === 0,
    { v1: p1.info.plugins.map((x) => `${x.pluginId}@${x.version}`), v2: p2.info.plugins.map((x) => `${x.pluginId}@${x.version}`), loads: loads() })
  check('preparePlugin: info is serializable', JSON.stringify(JSON.parse(JSON.stringify(p2.info))) === JSON.stringify(p2.info), {})

  const packs = join(store, 'packs')
  const stored = existsSync(packs) ? readdirSync(packs).sort() : []
  check('store: both versions kept side by side', stored.join() === '1.0.0,2.0.0', { stored, packs })

  const m1 = kuroco.listModels(p1.ref, 'synthetic-alpha')
  const m2 = kuroco.listModels(p2.ref, 'synthetic-alpha')
  await settle()
  check('listModels: per-version models from manifest, no plugin code',
    m1.map((x) => x.id).join() === 'syn-small' && m2.map((x) => x.id).join() === 'syn-small,syn-large' && loads().length === 0,
    { v1: m1, v2: m2, loads: loads() })

  const a2 = kuroco.createAgent(p2.ref, { pluginId: 'synthetic-alpha', hostDeps })
  const a1 = kuroco.createAgent(p1.ref, { pluginId: 'synthetic-alpha', hostDeps })
  const b2 = kuroco.createAgent(p2.ref, { pluginId: 'synthetic-beta', hostDeps })
  await settle()
  check('createAgent: no plugin code', loads().length === 0, { loads: loads() })

  const ev2 = await collect(await start(a2, req('acc-v2', { scenario: 'ok' })))
  check('start v2 alpha: loads only synthetic-alpha@2.0.0, completes',
    loads().join() === 'synthetic-alpha@2.0.0' && (texts(ev2)[0] ?? '').includes('synthetic-alpha@2.0.0') && term(ev2)?.status === 'completed' && seqOk(ev2, 'acc-v2'),
    { loads: loads(), text: texts(ev2), terminal: term(ev2) })

  const ev1 = await collect(await start(a1, req('acc-v1', { scenario: 'ok' })))
  check('start v1 alpha: loads synthetic-alpha@1.0.0 separately, v2 not replaced',
    loads().join() === 'synthetic-alpha@2.0.0,synthetic-alpha@1.0.0' && (texts(ev1)[0] ?? '').includes('synthetic-alpha@1.0.0') && term(ev1)?.status === 'completed',
    { loads: loads(), text: texts(ev1), terminal: term(ev1) })
  const ev2b = await collect(await start(a2, req('acc-v2b', { scenario: 'ok' })))
  check('start v2 alpha again: still v2, no reload',
    loads().length === 2 && (texts(ev2b)[0] ?? '').includes('synthetic-alpha@2.0.0'), { loads: loads(), text: texts(ev2b) })

  const evb = await collect(await start(b2, req('acc-beta', { scenario: 'echo', text: 'from-beta' })))
  check('start v2 beta: loaded on demand only now',
    loads().join() === 'synthetic-alpha@2.0.0,synthetic-alpha@1.0.0,synthetic-beta@2.0.0' && texts(evb).join() === 'from-beta' && term(evb)?.status === 'completed',
    { loads: loads(), text: texts(evb) })

  const [ra, rb, rw] = await Promise.all([
    start(a2, req('iso-a', { scenario: 'echo', text: 'only-a' })),
    start(a2, req('iso-b', { scenario: 'echo', text: 'only-b' })),
    start(a2, req('iso-w', { scenario: 'wait' })),
  ])
  const wDone = collect(rw)
  const [ea, eb] = await Promise.all([collect(ra), collect(rb)])
  const pending = await Promise.race([wDone.then(() => 'done', () => 'done'), new Promise((ok) => setTimeout(() => ok('pending'), PENDING_MS))])
  check('isolation: concurrent requests on one module keep ids and output apart',
    texts(ea).join() === 'only-a' && texts(eb).join() === 'only-b' && seqOk(ea, 'iso-a') && seqOk(eb, 'iso-b') && pending === 'pending' && loads().length === 3,
    { a: texts(ea), b: texts(eb), waiting: pending, loads: loads() })
  await within(rw.interrupt(), 'interrupt iso-w'); await within(rw.interrupt(), 'interrupt iso-w again')
  const ew = await wDone
  await within(rw.close(), 'close iso-w'); await within(rw.close(), 'close iso-w again')
  await within(ra.close(), 'close iso-a'); await within(ra.close(), 'close iso-a again')
  check('interrupt: only the waiting request is cancelled, exactly one terminal; interrupt/close repeat safely',
    term(ew)?.status === 'cancelled' && seqOk(ew, 'iso-w') && term(ea)?.status === 'completed' && term(eb)?.status === 'completed',
    { w: term(ew), a: term(ea)?.status, b: term(eb)?.status })

  const rc = await start(a2, req('acc-close', { scenario: 'wait' }))
  const cDone = collect(rc)
  await within(rc.close(), 'close acc-close'); await within(rc.close(), 'close acc-close again')
  const ec = await cDone
  check('close: releases a waiting run with one cancelled terminal', term(ec)?.status === 'cancelled', { terminal: term(ec) })

  // v1 の依頼が実行中のまま、別の依頼で v2 を使える（1 プロセスで 2 版が同時に動き、互いを置き換えない）。
  // どの手順にも時限があり、版を跨いだ直列化やブロックが起きた時は hang せずに不合格になる
  const loadsBeforeMix = loads().length
  const stillPending = (p) => Promise.race([p.then(() => 'done', () => 'done'), new Promise((ok) => setTimeout(() => ok('pending'), PENDING_MS))])
  // 始めた待機依頼の控え。途中で例外が出ても、最後に必ず close して読み切る
  const opened = []
  const completedWith = (evs, id, mark) => (texts(evs)[0] ?? '').includes(mark) && term(evs)?.status === 'completed' && seqOk(evs, id)
  // 待機する依頼を始めて最初のイベントまで読む。残りは rest で読み切る
  const openWaiting = async (agent, requestId) => {
    const run = await start(agent, req(requestId, { scenario: 'wait' }))
    const w = { run, first: undefined, rest: Promise.resolve([]) }
    opened.push(w)
    const it = run.events[Symbol.asyncIterator]()
    const first = await within(it.next(), `first event of ${requestId}`)
    const rest = (async () => {
      const out = first.done ? [] : [first.value]
      if (first.done) return out
      for (;;) { const n = await it.next(); if (n.done) return out; out.push(n.value) }
    })()
    // 誰も待っていない間に rest が reject しても unhandled rejection にしない（後で await した側には同じ例外が届く）
    rest.catch(() => {})
    w.first = first
    w.rest = rest
    return w
  }
  let mixError
  try {
    const w1 = await openWaiting(a1, 'mix-v1-wait')
    const e2m = await collect(await start(a2, req('mix-v2', { scenario: 'ok' })))
    const e2b = await collect(await start(b2, req('mix-v2-beta', { scenario: 'echo', text: 'beta-while-v1-runs' })))
    const e1m = await collect(await start(a1, req('mix-v1', { scenario: 'ok' })))
    const v1Still = await stillPending(w1.rest)
    check('concurrent versions: a v1 request is running (first output seen, still waiting)',
      w1.first.value?.type === 'output' && w1.first.value?.text === 'waiting' && v1Still === 'pending',
      { v1First: w1.first.value, v1Waiting: v1Still })
    check('concurrent versions: v2 alpha completes while the v1 request is running',
      completedWith(e2m, 'mix-v2', 'synthetic-alpha@2.0.0'), { text: texts(e2m), terminal: term(e2m) })
    check('concurrent versions: v2 beta completes while the v1 request is running',
      texts(e2b).join() === 'beta-while-v1-runs' && term(e2b)?.status === 'completed' && seqOk(e2b, 'mix-v2-beta'), { text: texts(e2b), terminal: term(e2b) })
    check('concurrent versions: another v1 request completes while the v1 request is running',
      completedWith(e1m, 'mix-v1', 'synthetic-alpha@1.0.0'), { text: texts(e1m), terminal: term(e1m) })
    check('concurrent versions: no reload or replacement while both versions are in use',
      loads().length === loadsBeforeMix, { loadsBefore: loadsBeforeMix, loads: loads() })

    // v2 の待機依頼を生かしたまま v1 を interrupt しても、v2 は巻き込まれない
    const w2 = await openWaiting(a2, 'mix-v2-wait')
    await within(w1.run.interrupt(), 'interrupt mix-v1-wait')
    const e1w = await within(w1.rest, 'events of mix-v1-wait after interrupt')
    await within(w1.run.close(), 'close mix-v1-wait')
    check('concurrent versions: the running v1 request then ends with its own single cancelled terminal',
      texts(e1w).join() === 'waiting' && term(e1w)?.status === 'cancelled' && seqOk(e1w, 'mix-v1-wait') && loads().length === loadsBeforeMix,
      { text: texts(e1w), terminal: term(e1w), loads: loads() })
    const v2Still = await stillPending(w2.rest)
    const e2a = await collect(await start(a2, req('mix-v2-after', { scenario: 'ok' })))
    check('concurrent versions: interrupting the v1 request leaves a waiting v2 request running',
      w2.first.value?.requestId === 'mix-v2-wait' && w2.first.value?.type === 'output' && v2Still === 'pending'
        && completedWith(e2a, 'mix-v2-after', 'synthetic-alpha@2.0.0'),
      { v2First: w2.first.value, v2Waiting: v2Still, after: texts(e2a), terminal: term(e2a) })
    await within(w2.run.interrupt(), 'interrupt mix-v2-wait')
    const e2w = await within(w2.rest, 'events of mix-v2-wait after interrupt')
    await within(w2.run.close(), 'close mix-v2-wait')
    check('concurrent versions: the waiting v2 request ends only with its own single cancelled terminal',
      texts(e2w).join() === 'waiting' && term(e2w)?.status === 'cancelled' && seqOk(e2w, 'mix-v2-wait') && loads().length === loadsBeforeMix,
      { text: texts(e2w), terminal: term(e2w), loads: loads() })

    // v1 と v2 で同じ requestId を同時に使っても、イベントが混ざらない
    const [s1, s2] = await Promise.all([
      start(a1, req('mix-same-id', { scenario: 'ok' })),
      start(a2, req('mix-same-id', { scenario: 'ok' })),
    ])
    const [es1, es2] = await Promise.all([collect(s1), collect(s2)])
    const onlyOwn = (evs, mine, other) => (texts(evs)[0] ?? '').includes(mine) && texts(evs).every((t) => !t.includes(other))
    check('concurrent versions: the same requestId on v1 and v2 at the same time stays apart',
      onlyOwn(es1, 'synthetic-alpha@1.0.0', 'synthetic-alpha@2.0.0') && onlyOwn(es2, 'synthetic-alpha@2.0.0', 'synthetic-alpha@1.0.0')
        && term(es1)?.status === 'completed' && term(es2)?.status === 'completed' && seqOk(es1, 'mix-same-id') && seqOk(es2, 'mix-same-id')
        && es1.length === e1m.length && es2.length === e2m.length,
      { v1: texts(es1), v2: texts(es2), v1Terminal: term(es1), v2Terminal: term(es2), counts: [es1.length, e1m.length, es2.length, e2m.length] })

    // 待機中の同じ requestId を v1 と v2 で同時に使い、v1 だけを interrupt しても v2 は巻き込まれない
    const x1 = await openWaiting(a1, 'mix-same-wait')
    const x2 = await openWaiting(a2, 'mix-same-wait')
    const t0 = Date.now()
    await within(x1.run.interrupt(), 'interrupt mix-same-wait on v1')
    const ex1 = await within(x1.rest, 'events of mix-same-wait on v1 after interrupt')
    const cancelMs = Date.now() - t0
    await within(x1.run.close(), 'close mix-same-wait on v1')
    const x2Still = await stillPending(x2.rest)
    check('concurrent versions: with the same waiting requestId on v1 and v2, interrupting v1 cancels only v1',
      texts(ex1).join() === 'waiting' && term(ex1)?.status === 'cancelled' && seqOk(ex1, 'mix-same-wait')
        && x2.first.value?.requestId === 'mix-same-wait' && x2.first.value?.type === 'output' && x2Still === 'pending' && loads().length === loadsBeforeMix,
      { v1Text: texts(ex1), v1Terminal: term(ex1), v2First: x2.first.value, v2Waiting: x2Still, interruptToTerminalMs: cancelMs, pendingWindowMs: PENDING_MS })
    await within(x2.run.interrupt(), 'interrupt mix-same-wait on v2')
    const ex2 = await within(x2.rest, 'events of mix-same-wait on v2 after interrupt')
    await within(x2.run.close(), 'close mix-same-wait on v2')
    check('concurrent versions: the v2 request with the same requestId then ends with its own single cancelled terminal',
      texts(ex2).join() === 'waiting' && term(ex2)?.status === 'cancelled' && seqOk(ex2, 'mix-same-wait') && loads().length === loadsBeforeMix,
      { text: texts(ex2), terminal: term(ex2), loads: loads() })
  } catch (e) {
    mixError = e instanceof Error ? e.message : String(e)
  } finally {
    // 例外で抜けた時も、始めた待機依頼を閉じて読み切る（時限つき。ここでの失敗は上の mixError で既に不合格になっている）
    for (const w of opened) {
      await within(Promise.resolve().then(() => w.run.close()), 'close of a waiting request').catch(() => {})
      await within(Promise.resolve(w.rest), 'events of a waiting request').catch(() => {})
    }
  }
  check('concurrent versions: every step settled within the time limit (no hang, no unexpected error)', mixError === undefined, { error: mixError })

  const eu = await collect(await start(a2, req('acc-model', { scenario: 'ok' }, { modelId: 'no-such-model' })))
  check('start: unknown model is a failed terminal, no substitution',
    eu.length === 1 && term(eu)?.status === 'failed' && term(eu)?.failure?.code === 'unsupported_model', { terminal: term(eu) })
  const em = await collect(await start(a2, req('acc-mt', { scenario: 'missing-terminal' })))
  check('events ending without terminal are closed as a common failure',
    term(em)?.status === 'failed' && term(em)?.failure?.code === 'missing_terminal', { terminal: term(em) })

  const d = await errOf(kuroco.preparePlugin({ source, version: '1.0.0', target: T, expectedDigest: 'f'.repeat(64) }))
  check('preparePlugin: wrong expectedDigest is an integrity failure', d === 'integrity/digest_mismatch', { error: d })
  const u = new URL(cfg.versionListUrl)
  const o = await errOf(kuroco.inspectSource({ versionListUrl: `https://localhost:${u.port}${u.pathname}` }))
  check('inspectSource: source outside the allow-list is refused', o === 'fetch/source_not_allowed', { error: o })
  const h = await errOf(kuroco.inspectSource({ versionListUrl: `http://127.0.0.1:${u.port}${u.pathname}` }))
  check('inspectSource: non-https is refused', h === 'fetch/not_https', { error: h })

  // host と異なる対象の成果物: 準備・照会・createAgent はでき、start はコードを読まずに unsupported/target_mismatch の終端
  const loadsBeforeForeign = loads().length
  const pf = await kuroco.preparePlugin({ source: { versionListUrl: cfg.foreign.versionListUrl }, version: cfg.foreign.version, target: cfg.foreign.target })
  const mf = kuroco.listModels(pf.ref, 'synthetic-alpha')
  const af = kuroco.createAgent(pf.ref, { pluginId: 'synthetic-alpha', hostDeps })
  const ef = await collect(await start(af, req('acc-foreign', { scenario: 'ok' })))
  check('foreign target: prepare / listModels / createAgent work, start is unsupported/target_mismatch without loading code',
    pf.info.sha256 === cfg.foreign.sha256 && mf.map((x) => x.id).join() === 'syn-small,syn-large' && ef.length === 1 && term(ef)?.status === 'failed'
      && term(ef)?.failure?.category === 'unsupported' && term(ef)?.failure?.code === 'target_mismatch' && loads().length === loadsBeforeForeign,
    { target: cfg.foreign.target, models: mf.map((x) => x.id), terminal: term(ef), loadsBefore: loadsBeforeForeign, loads: loads() })

  // 自己完結の形（a: bundle / b: パック内相対 import / c-missing: 解決できない bare import / c-inpack: パック内 node_modules への bare import）
  const shapeRun = async (c, requestId) => {
    // マーカー: 入口の本体が評価された回数（準備前・start 直前・start 後）
    const n = () => loads().filter((x) => x === c.id).length
    const before = n()
    const p = await kuroco.preparePlugin({ source: { versionListUrl: cfg.shapes.versionListUrl }, version: c.version, target: T })
    const a = kuroco.createAgent(p.ref, { pluginId: c.id, hostDeps })
    const beforeStart = n()
    const ev = await collect(await start(a, req(requestId, {})))
    return { text: texts(ev), terminal: term(ev), marker: { before, beforeStart, afterStart: n() } }
  }
  const shapeOk = (c, r) => r.terminal?.status === 'completed' && r.text.join() === `${c.id} dep=${cfg.shapes.expectText}`
  for (const c of cfg.shapes.cases) {
    const r = await shapeRun(c, `shape-${c.kind}`)
    check(`shape ${c.kind}: prepare / createAgent evaluate no entry code`, r.marker.before === 0 && r.marker.beforeStart === 0, r.marker)
    if (c.expect === 'completed') check(`shape ${c.kind}: self-contained pack loads once at start and completes`, shapeOk(c, r) && r.marker.afterStart === 1, r)
    else if (c.expect === 'load-failed') {
      check(`shape ${c.kind}: unresolvable bare import is a typed load failure (failed terminal, no throw)`,
        r.text.length === 0 && r.terminal?.status === 'failed' && r.terminal?.failure?.category === 'load' && r.terminal?.failure?.code === 'import_failed' && r.marker.afterStart === 0, r)
    } else console.log(JSON.stringify({ record: `shape ${c.kind}: observed only, not a pass/fail check`, detail: r }))
  }
  const firstOk = cfg.shapes.cases.find((c) => c.expect === 'completed')
  const again = await shapeRun(firstOk, 'shape-after-failure')
  check('shape: after a load failure the host process keeps running other packs, without reloading',
    shapeOk(firstOk, again) && again.marker.before === 1 && again.marker.afterStart === 1, again)

  // 契約 v2（仕様 §6.10 ケース 19）: Claude 相当・Codex 相当・JAI 相当の合成 fixture を、同じ consumer 1 つに流す。
  // consumer はイベントの type だけで表示・制御する（プラグイン名・ベンダー名の分岐も、生の SDK イベントも無い）
  const v2Log = (key, requestId) => ((globalThis.__kurocoV2 ??= {})[key] ?? []).filter((x) => x.startsWith(`${requestId}:`)).map((x) => x.slice(requestId.length + 1))
  const consumeV2 = async (h, interruptOn) => {
    const view = { text: '', delta: '', tools: [], progress: [], context: '', approvals: [], questions: 0, states: [], final: '' }
    const events = []
    const answerResults = []
    for await (const e of h.events) {
      events.push(e)
      if (interruptOn !== undefined && e.type === interruptOn) void h.interrupt()
      switch (e.type) {
        case 'message.delta': if (e.block === 'text') view.delta += e.textDelta; break
        case 'message.block': if (e.block === 'text') view.text += e.text; break
        case 'tool.called': view.tools.push(`${e.name}(${e.input.known ? JSON.stringify(e.input.value) : '?'})`); break
        case 'tool.finished': view.tools.push(`${e.callId}:${e.outcome}:${e.output.known ? e.output.value : '?'}`); break
        case 'task': view.progress.push(`${e.taskId}:${e.phase}`); break
        case 'context.usage': view.context = `${e.usedTokens.known ? e.usedTokens.value : '?'}/${e.limitTokens.known ? e.limitTokens.value : '?'}`; break
        case 'approval.requested': view.approvals.push(e.kind); break
        case 'question.requested': {
          view.questions++
          const answers = e.questions.map((q) => (q.answer === 'text' ? { questionId: q.id, text: 'blue' } : { questionId: q.id, optionIds: [q.options[0]?.id ?? ''] }))
          void h.answerQuestion({ questionRequestId: e.questionRequestId, outcome: 'answered', answers }).then((r) => { answerResults.push(r) })
          break
        }
        case 'state': view.states.push(e.state); break
        case 'terminal': view.final = e.status; break
        default: break
      }
    }
    return { view, events, answerResults }
  }
  const v2Run = async (pluginId, requestId, { approve = true, hang = false, interruptOn, input = {} } = {}) => {
    const windowCalls = []
    const deps = {
      log: () => {},
      requestApproval: (r, signal) => {
        windowCalls.push(r.kind)
        // hang: 中断で失効するまで応答せず、失効の後で遅れて approved: true を返す
        if (hang) return new Promise((ok) => { signal?.addEventListener('abort', () => ok({ approved: true }), { once: true }) })
        return Promise.resolve({ approved: approve })
      },
    }
    const p = await kuroco.preparePlugin({ source: { versionListUrl: cfg.v2.versionListUrl }, version: cfg.v2.version, target: T })
    const a = kuroco.createAgent(p.ref, { pluginId, hostDeps: deps })
    const h = await start(a, req(requestId, input, { hostContractVersions: [1, 2], interaction: { approval: true, question: true } }))
    const r = await within(consumeV2(h, interruptOn), `v2 run ${requestId}`)
    await new Promise((ok) => setTimeout(ok, 30))
    const types = r.events.map((e) => e.type)
    return {
      view: r.view, types, contractVersion: h.contractVersion, windowCalls, answerResults: r.answerResults,
      seqOk: seqOk(r.events, requestId), terminal: term(r.events),
      resolutions: r.events.filter((e) => e.type === 'approval.resolved' || e.type === 'question.resolved').map((e) => `${e.type}:${e.resolution}`),
      executed: v2Log('executed', requestId), decisions: v2Log('decisions', requestId), delivered: v2Log('delivered', requestId),
    }
  }
  const [vClaude, vCodex, vJai] = cfg.v2.plugins
  const c1 = await v2Run(vClaude, 'v2-claude')
  check('v2 claude-like: one consumer shows text / tool / context, the approved operation runs once, host seq is contiguous',
    c1.contractVersion === 2 && c1.view.final === 'completed' && c1.view.text === 'Hello world' && c1.view.delta === 'Hello world' && c1.view.tools.join('|') === 'Bash({"cmd":"ls"})|c1:succeeded:ok'
      && c1.view.context === '1200/200000' && c1.view.approvals.join() === 'operation' && c1.windowCalls.join() === 'operation'
      && c1.executed.join() === 'Bash' && c1.view.states.includes('waiting_input') && c1.view.states.at(-1) === 'idle' && c1.seqOk, c1)
  const x1 = await v2Run(vCodex, 'v2-codex')
  check('v2 codex-like: the same consumer shows progress, and unknown tool input / output / context limit stay unknown (not 0 or empty)',
    x1.contractVersion === 2 && x1.view.final === 'completed' && x1.view.text === 'done' && x1.view.tools.join('|') === 'apply_patch(?)|c1:succeeded:?'
      && x1.view.progress.join() === 't1:started,t1:updated,t1:ended' && x1.view.context === '900/?' && x1.view.approvals.join() === 'plan'
      && x1.executed.join() === 'apply_patch' && x1.seqOk, x1)
  const j1 = await v2Run(vJai, 'v2-jai')
  check('v2 jai-like: the same consumer answers the question, the answer reaches the plugin once and is not turned into text or ignored',
    j1.contractVersion === 2 && j1.view.final === 'completed' && j1.view.questions === 1 && j1.view.text === 'answer=a,blue' && j1.delivered.join() === 'answered'
      && j1.answerResults.length === 1 && j1.answerResults[0]?.accepted === true && j1.resolutions.join() === 'question.resolved:answered'
      && j1.windowCalls.length === 0 && j1.seqOk, j1)
  const d1 = await v2Run(vClaude, 'v2-claude-deny', { approve: false })
  check('v2 approval denied: the operation is not executed and tool.finished is denied',
    d1.view.final === 'completed' && d1.executed.length === 0 && d1.decisions.join() === 'false' && d1.view.tools.join('|') === 'Bash({"cmd":"ls"})|c1:denied:?' && d1.seqOk, d1)
  const i1 = await v2Run(vClaude, 'v2-claude-interrupt', { hang: true, interruptOn: 'approval.requested' })
  check('v2 interrupt while an approval is pending: expired before terminal, cancelled, nothing executed, a late approved:true is discarded',
    i1.view.final === 'cancelled' && i1.executed.length === 0 && !i1.decisions.includes('true') && i1.resolutions.join() === 'approval.resolved:expired'
      && i1.types.indexOf('approval.resolved') < i1.types.indexOf('terminal') && !i1.view.tools.some((t) => t.includes('succeeded')) && i1.seqOk, i1)
  const f1 = await v2Run(vJai, 'v2-jai-forbidden', { input: { scenario: 'forbidden' } })
  check('v2 plugin-emitted state waiting_input ends the run as contract / plugin_event_forbidden',
    f1.terminal?.status === 'failed' && f1.terminal?.failure?.category === 'contract' && f1.terminal?.failure?.code === 'plugin_event_forbidden' && !f1.view.states.includes('waiting_input'), f1)
  // 契約 v2（仕様 §6.10 ケース 12・13）: 起動前の照合を createAgent → start の実経路で確かめる。
  // 照合で落ちる時は、プラグインのコードを読まず、承認窓口も呼ばない
  const v2Pre = async (requestId, deps, extra) => {
    const before = loads().length
    const p = await kuroco.preparePlugin({ source: { versionListUrl: cfg.v2.versionListUrl }, version: cfg.v2.version, target: T })
    const a = kuroco.createAgent(p.ref, { pluginId: vClaude, hostDeps: deps })
    let failure
    let thrown = false
    let types = []
    try {
      const h = await start(a, req(requestId, {}, extra))
      const r = await within(consumeV2(h), `v2 pre ${requestId}`)
      types = r.events.map((e) => e.type)
      failure = r.events.find((e) => e.type === 'terminal')?.failure
    } catch (e) {
      thrown = true
      failure = typeof e?.toFailure === 'function' ? e.toFailure() : { category: e?.category, code: e?.code, message: e instanceof Error ? e.message : String(e) }
    }
    await new Promise((ok) => setTimeout(ok, 30))
    return { failure, thrown, types, loadsDelta: loads().length - before, pluginRan: JSON.stringify(globalThis.__kurocoV2 ?? {}).includes(`${requestId}:`) }
  }
  const preWindow = []
  const n12 = await v2Pre('v2-pre-hostver', { log: () => {}, requestApproval: (r) => { preWindow.push(r.kind); return Promise.resolve({ approved: true }) } }, { interaction: { approval: true, question: true } })
  check('v2 start negotiation (6.10-12): createAgent -> start without hostContractVersions fails as unsupported / host_contract_unsupported before any plugin code',
    n12.failure?.category === 'unsupported' && n12.failure?.code === 'host_contract_unsupported' && n12.loadsDelta === 0 && !n12.pluginRan && preWindow.length === 0
      && !n12.types.some((t) => t !== 'terminal'), { ...n12, preWindow })
  const n13 = await v2Pre('v2-pre-interaction', { log: () => {} }, { hostContractVersions: [1, 2], interaction: { approval: true, question: true } })
  check('v2 start negotiation (6.10-13): interaction.approval without an approval window fails as unsupported / interaction_mismatch before any plugin code',
    n13.failure?.category === 'unsupported' && n13.failure?.code === 'interaction_mismatch' && n13.loadsDelta === 0 && !n13.pluginRan
      && !n13.types.some((t) => t !== 'terminal'), n13)
} catch (e) {
  check('host ran without an unexpected exception', false, { error: e instanceof Error ? (e.stack ?? e.message) : String(e) })
}

console.log(JSON.stringify({ summary: { passed: total - failed, total } }))
process.exit(failed === 0 ? 0 : 1)
