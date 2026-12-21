// 受入用のホスト。Node でも Bun 単体実行ファイルでも同じこのファイルを使う。
// 候補アーカイブから入れた @kuroco/runtime だけを import し、repo のソースは参照しない。
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createKuroco } from '@kuroco/runtime'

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
const collect = async (h) => { const out = []; for await (const e of h.events) out.push(e); return out }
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
const settle = () => new Promise((ok) => setTimeout(ok, 100))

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

  const ev2 = await collect(await a2.start(req('acc-v2', { scenario: 'ok' })))
  check('start v2 alpha: loads only synthetic-alpha@2.0.0, completes',
    loads().join() === 'synthetic-alpha@2.0.0' && (texts(ev2)[0] ?? '').includes('synthetic-alpha@2.0.0') && term(ev2)?.status === 'completed' && seqOk(ev2, 'acc-v2'),
    { loads: loads(), text: texts(ev2), terminal: term(ev2) })

  const ev1 = await collect(await a1.start(req('acc-v1', { scenario: 'ok' })))
  check('start v1 alpha: loads synthetic-alpha@1.0.0 separately, v2 not replaced',
    loads().join() === 'synthetic-alpha@2.0.0,synthetic-alpha@1.0.0' && (texts(ev1)[0] ?? '').includes('synthetic-alpha@1.0.0') && term(ev1)?.status === 'completed',
    { loads: loads(), text: texts(ev1), terminal: term(ev1) })
  const ev2b = await collect(await a2.start(req('acc-v2b', { scenario: 'ok' })))
  check('start v2 alpha again: still v2, no reload',
    loads().length === 2 && (texts(ev2b)[0] ?? '').includes('synthetic-alpha@2.0.0'), { loads: loads(), text: texts(ev2b) })

  const evb = await collect(await b2.start(req('acc-beta', { scenario: 'echo', text: 'from-beta' })))
  check('start v2 beta: loaded on demand only now',
    loads().join() === 'synthetic-alpha@2.0.0,synthetic-alpha@1.0.0,synthetic-beta@2.0.0' && texts(evb).join() === 'from-beta' && term(evb)?.status === 'completed',
    { loads: loads(), text: texts(evb) })

  const [ra, rb, rw] = await Promise.all([
    a2.start(req('iso-a', { scenario: 'echo', text: 'only-a' })),
    a2.start(req('iso-b', { scenario: 'echo', text: 'only-b' })),
    a2.start(req('iso-w', { scenario: 'wait' })),
  ])
  const wDone = collect(rw)
  const [ea, eb] = await Promise.all([collect(ra), collect(rb)])
  const pending = await Promise.race([wDone.then(() => 'done'), new Promise((ok) => setTimeout(() => ok('pending'), 30))])
  check('isolation: concurrent requests on one module keep ids and output apart',
    texts(ea).join() === 'only-a' && texts(eb).join() === 'only-b' && seqOk(ea, 'iso-a') && seqOk(eb, 'iso-b') && pending === 'pending' && loads().length === 3,
    { a: texts(ea), b: texts(eb), waiting: pending, loads: loads() })
  await rw.interrupt(); await rw.interrupt()
  const ew = await wDone
  await rw.close(); await rw.close(); await ra.close(); await ra.close()
  check('interrupt: only the waiting request is cancelled, exactly one terminal; interrupt/close repeat safely',
    term(ew)?.status === 'cancelled' && seqOk(ew, 'iso-w') && term(ea)?.status === 'completed' && term(eb)?.status === 'completed',
    { w: term(ew), a: term(ea)?.status, b: term(eb)?.status })

  const rc = await a2.start(req('acc-close', { scenario: 'wait' }))
  const cDone = collect(rc)
  await rc.close(); await rc.close()
  const ec = await cDone
  check('close: releases a waiting run with one cancelled terminal', term(ec)?.status === 'cancelled', { terminal: term(ec) })

  // v1 の依頼が実行中のまま、別の依頼で v2 を使える（1 プロセスで 2 版が同時に動き、互いを置き換えない）
  const loadsBeforeMix = loads().length
  const r1w = await a1.start(req('mix-v1-wait', { scenario: 'wait' }))
  const it1 = r1w.events[Symbol.asyncIterator]()
  const first1 = await it1.next()
  const w1Done = (async () => {
    const out = first1.done ? [] : [first1.value]
    if (first1.done) return out
    for (;;) { const n = await it1.next(); if (n.done) return out; out.push(n.value) }
  })()
  const e2m = await collect(await a2.start(req('mix-v2', { scenario: 'ok' })))
  const e2b = await collect(await b2.start(req('mix-v2-beta', { scenario: 'echo', text: 'beta-while-v1-runs' })))
  const e1m = await collect(await a1.start(req('mix-v1', { scenario: 'ok' })))
  const v1Still = await Promise.race([w1Done.then(() => 'done'), new Promise((ok) => setTimeout(() => ok('pending'), 30))])
  check('concurrent versions: while a v1 request is running, other requests use v2 (and v1) without reload or replacement',
    first1.value?.type === 'output' && first1.value?.text === 'waiting'
      && (texts(e2m)[0] ?? '').includes('synthetic-alpha@2.0.0') && term(e2m)?.status === 'completed' && seqOk(e2m, 'mix-v2')
      && texts(e2b).join() === 'beta-while-v1-runs' && term(e2b)?.status === 'completed' && seqOk(e2b, 'mix-v2-beta')
      && (texts(e1m)[0] ?? '').includes('synthetic-alpha@1.0.0') && term(e1m)?.status === 'completed' && seqOk(e1m, 'mix-v1')
      && v1Still === 'pending' && loads().length === loadsBeforeMix,
    { v1First: first1.value, v2: texts(e2m), v2beta: texts(e2b), v1: texts(e1m), v1Waiting: v1Still, loadsBefore: loadsBeforeMix, loads: loads() })
  await r1w.interrupt()
  const e1w = await w1Done
  await r1w.close()
  check('concurrent versions: the running v1 request then ends with its own single cancelled terminal',
    texts(e1w).join() === 'waiting' && term(e1w)?.status === 'cancelled' && seqOk(e1w, 'mix-v1-wait') && loads().length === loadsBeforeMix,
    { text: texts(e1w), terminal: term(e1w), loads: loads() })

  const eu = await collect(await a2.start(req('acc-model', { scenario: 'ok' }, { modelId: 'no-such-model' })))
  check('start: unknown model is a failed terminal, no substitution',
    eu.length === 1 && term(eu)?.status === 'failed' && term(eu)?.failure?.code === 'unsupported_model', { terminal: term(eu) })
  const em = await collect(await a2.start(req('acc-mt', { scenario: 'missing-terminal' })))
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
  const ef = await collect(await af.start(req('acc-foreign', { scenario: 'ok' })))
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
    const ev = await collect(await a.start(req(requestId, {})))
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
} catch (e) {
  check('host ran without an unexpected exception', false, { error: e instanceof Error ? (e.stack ?? e.message) : String(e) })
}

console.log(JSON.stringify({ summary: { passed: total - failed, total } }))
process.exit(failed === 0 ? 0 : 1)
