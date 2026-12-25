// #5 の変異確認。runtime の準備・照会・createAgent にプラグイン入口の import を 1 か所ずつ差し込み、
// 受入（acceptance/run.mjs）が該当の検査で落ちる事を確かめる。
// build 出力（packages/runtime/dist）は読むだけで書き換えない。差し込んだ index.js は一時ディレクトリに作り、
// 受入が repo の外へ入れた runtime の写し（一時ディレクトリの node_modules/@kuroco/runtime）だけを
// 環境変数 KUROCO_ACCEPT_RUNTIME_INDEX で差し替える。候補アーカイブ（tgz）は変異の無い build 出力から作られる。
// 受入の出力先も、受入が使う一時ディレクトリ（TMPDIR）も、この確認の一時ディレクトリの中にする。既定の artifacts/ は書き換えない。
// 受入は別のプロセスグループで動かし、時限切れ・SIGINT・SIGTERM・SIGHUP の時は子孫ごと止めて一時ディレクトリを消す。
// 先に `npm run build` が要る（`npm run acceptance:mutation` は build してから実行する）。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
// 変異の既定の対象。旧 API（createKuroco ほか）の実装は legacy.js に在り、index.js は新しい公開入口の再 export だけ
const DEFAULT_FILE = 'legacy.js'
const SOURCE = join(ROOT, 'packages', 'runtime', 'dist', 'src', DEFAULT_FILE)
const LABELS = ['node', 'bun-standalone']
const RUN_TIMEOUT_RAW = process.env.KUROCO_MUTATION_RUN_TIMEOUT_MS
// 受けるのは 10 進の整数（数字だけ）。空文字・小数・符号つき・0x10・1e3 は拒否する（run.mjs の時限値と同じ規則）
const RUN_TIMEOUT_MS = RUN_TIMEOUT_RAW === undefined ? 600000 : /^[0-9]+$/.test(RUN_TIMEOUT_RAW) ? Number(RUN_TIMEOUT_RAW) : NaN
// 数でない値・0 以下・setTimeout の上限を超える値は拒否する（NaN では setTimeout がすぐ発火する）
if (!Number.isFinite(RUN_TIMEOUT_MS) || RUN_TIMEOUT_MS <= 0 || RUN_TIMEOUT_MS > 2147483647) {
  console.error(`FAILED: KUROCO_MUTATION_RUN_TIMEOUT_MS は 1 以上 2147483647 以下の 10 進の整数（ms、数字だけ）で指定する（指定された値: ${JSON.stringify(RUN_TIMEOUT_RAW)}）`)
  process.exit(1)
}
// 受入に SIGTERM を送ってから、残りを子孫ごと SIGKILL するまでの猶予
const GRACE_MS = 5000
const sha = (s) => createHash('sha256').update(s).digest('hex')

const MUTATIONS = [
  {
    name: 'preparePlugin が入口を import する',
    at: /refs\.set\(ref, p\);?/,
    make: (s) => `await loadPlugin(p, [...p.manifests.values()][0]).catch(() => {}); ${s}`,
    expectFail: 'preparePlugin: 2 versions prepared, digests match, no plugin code',
  },
  {
    name: 'listModels が入口を import する',
    at: /return manifestOf\(resolveRef\(ref\), pluginId\)\.models\.map/,
    make: (s) => `{ const p_ = resolveRef(ref); void loadPlugin(p_, manifestOf(p_, pluginId)).catch(() => {}); } ${s}`,
    expectFail: 'listModels: per-version models from manifest, no plugin code',
  },
  {
    name: 'createAgent が入口を import する',
    at: /Object\.freeze\(deps\);?/,
    make: (s) => `${s} void loadPlugin(p, m).catch(() => {});`,
    expectFail: 'createAgent: no plugin code',
  },
  {
    name: 'v2: 承認窓口の応答を常に approved として扱う',
    file: 'run2.js',
    at: /d\['approved'\] === true \? 'approved' : 'denied'/,
    make: () => `'approved'`,
    expectFail: 'v2 approval denied: the operation is not executed and tool.finished is denied',
  },
  {
    name: 'v2: プラグインが出した禁止イベントを契約違反にしない',
    file: 'run2.js',
    at: /violation\('plugin_event_forbidden',/,
    make: () => `void ('plugin_event_forbidden',`,
    expectFail: 'v2 plugin-emitted state waiting_input ends the run as contract / plugin_event_forbidden',
  },
  {
    name: 'v2: runtime が差し込むイベントで seq を進めない',
    file: 'run2.js',
    at: /\.\.\.body, requestId, seq: hostSeq\+\+/,
    make: (s) => s.replace('hostSeq++', 'hostSeq'),
    expectFail: 'v2 claude-like: one consumer shows text / tool / context, the approved operation runs once, host seq is contiguous',
  },
  {
    name: 'v2: 起動前の照合の失敗を無視して起動へ進む',
    at: /if \(!neg\.ok\)/,
    make: () => `if (false)`,
    expectFail: 'v2 start negotiation (6.10-12): createAgent -> start without hostContractVersions fails as unsupported / host_contract_unsupported before any plugin code',
  },
]

if (!existsSync(SOURCE)) { console.error(`FAILED: ${SOURCE} が無い（先に npm run build）`); process.exit(1) }
const original = readFileSync(SOURCE, 'utf8')
// 変異ごとの対象 file（mu.file。dist/src の直下。省略時は legacy.js）の、変異前の中身
const sourceOf = (f) => join(ROOT, 'packages', 'runtime', 'dist', 'src', f ?? DEFAULT_FILE)
const originals = new Map([[DEFAULT_FILE, original]])
for (const mu of MUTATIONS) {
  const f = mu.file ?? DEFAULT_FILE
  if (originals.has(f)) continue
  if (!existsSync(sourceOf(f))) { console.error(`FAILED: ${sourceOf(f)} が無い（先に npm run build）`); process.exit(1) }
  originals.set(f, readFileSync(sourceOf(f), 'utf8'))
}
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'kuroco-mutation-')))
// 受入とその子孫が作る一時ファイルもここに入れる（途中で止めても TMP ごと消える）
const CHILD_TMP = join(TMP, 'tmp')
mkdirSync(CHILD_TMP)

let current
// 受入のプロセスグループ（子孫を含む）を止める。グループを作れない環境では子だけを止める
function killTree(c) {
  if (!c?.pid) return
  try { process.kill(-c.pid, 'SIGKILL') } catch { try { c.kill('SIGKILL') } catch { /* 既に終わっている */ } }
}
// 受入（run.mjs）は自分の子を別のプロセスグループで動かすので、受入のグループを SIGKILL するだけでは孫が残る。
// 先に SIGTERM を送って受入自身に子孫を止めさせ、終わるか猶予が過ぎたら、残りをグループごと止める
function stopAcceptance(c) {
  if (!c?.pid || c.exitCode !== null || c.signalCode !== null) { killTree(c); return Promise.resolve() }
  return new Promise((ok) => {
    const finish = () => { clearTimeout(t); killTree(c); ok() }
    const t = setTimeout(finish, GRACE_MS)
    c.once('exit', finish)
    try { c.kill('SIGTERM') } catch { finish() }
  })
}
function removeTmp() {
  try { rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* 下の existsSync で不合格にする */ }
  return !existsSync(TMP)
}
let interrupted = false
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  process.on(sig, async () => {
    if (interrupted) return
    interrupted = true
    await stopAcceptance(current)
    const removed = removeTmp()
    console.error(`中断（${sig}）: 受入のプロセスを止めた。一時ディレクトリの削除: ${removed ? 'ok' : 'FAIL'}`)
    process.exit(code)
  })
}

// mutatedIndex を渡すと、受入が入れた runtime の写しの index.js をそのファイルで差し替えて実行する
function runAcceptance(mutatedIndex, fileName) {
  // 中断の処理が始まった後は、新しい受入を始めない
  if (interrupted) return new Promise(() => {})
  return new Promise((res) => {
    const art = mkdtempSync(join(TMP, 'art-'))
    const env = { ...process.env, KUROCO_ACCEPT_ART: art, TMPDIR: CHILD_TMP, TMP: CHILD_TMP, TEMP: CHILD_TMP }
    delete env.KUROCO_ACCEPT_RUNTIME_INDEX
    delete env.KUROCO_ACCEPT_KEEP
    delete env.KUROCO_ACCEPT_RUNTIME_FILE
    if (mutatedIndex) env.KUROCO_ACCEPT_RUNTIME_INDEX = mutatedIndex
    if (mutatedIndex && fileName) env.KUROCO_ACCEPT_RUNTIME_FILE = fileName
    const c = spawn(process.execPath, ['acceptance/run.mjs'], { cwd: ROOT, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    current = c
    let out = ''
    let err = ''
    let timedOut = false
    c.stdout.on('data', (d) => { out = (out + d).slice(-1500) })
    c.stderr.on('data', (d) => { err = (err + d).slice(-1500) })
    let settled = false
    // 時限切れ: 受入に子孫を止めさせてから残りを止める。pipe が残っても待たないよう stdout・stderr を閉じて結果を返す
    const timer = setTimeout(() => {
      timedOut = true
      void stopAcceptance(c).then(() => {
        c.stdout.destroy()
        c.stderr.destroy()
        done(-2, `\ntimeout: 受入が ${RUN_TIMEOUT_MS} ms で終わらず、子孫ごと止めた`)
      })
    }, RUN_TIMEOUT_MS)
    const done = (exit, note = '') => {
      // 中断の処理中は結果を返さない（次の変異へ進ませない）
      if (settled || interrupted) return
      settled = true
      clearTimeout(timer)
      killTree(c) // 受入が終わった後に残った子孫があれば止める
      current = undefined
      const file = join(art, 'acceptance-result.json')
      let result
      try { result = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined } catch { result = undefined }
      res({ exit, timedOut, result, tail: `${out}\n${err}${note}` })
    }
    c.on('error', (e) => done(-1, `\n${String(e)}`))
    c.on('close', (code) => done(timedOut ? -2 : code, timedOut ? `\ntimeout: 受入が ${RUN_TIMEOUT_MS} ms で終わらず、子孫ごと止めた` : ''))
  })
}
const failedOf = (result, label) => {
  const run = (result?.runs ?? []).find((x) => x.label === label)
  return run ? { exit: run.exit, passed: run.passed, total: run.total, failed: run.checks.filter((c) => !c.ok).map((c) => c.check) } : undefined
}

let ok = true
let baseArchives
try {
  // 0. 変異なしでは通る事（落ちる原因が変異である事の前提）
  const base = await runAcceptance()
  const baseOk = base.exit === 0 && base.result?.ok === true && base.result?.runtimeIndexOverride === undefined
  baseArchives = JSON.stringify((base.result?.archives ?? []).map((a) => [a.name, a.sha256]))
  console.log(`baseline（変異なし）: ${baseOk ? 'PASS' : 'FAIL'}${LABELS.map((l) => { const f = failedOf(base.result, l); return f ? ` [${l}] ${f.passed}/${f.total}` : ` [${l}] 結果なし` }).join('')}`)
  if (!baseOk) { ok = false; console.log(base.tail) }

  for (const [i, mu] of MUTATIONS.entries()) {
    const src = originals.get(mu.file ?? DEFAULT_FILE)
    const hits = src.match(new RegExp(mu.at.source, 'g')) ?? []
    if (hits.length !== 1) {
      ok = false
      console.log(`mutation「${mu.name}」: FAIL 差し込む場所が ${hits.length} か所（ちょうど 1 か所が要る）`)
      continue
    }
    const mutated = src.replace(mu.at, (s) => mu.make(s))
    const file = join(TMP, `index-mutated-${i}.js`)
    writeFileSync(file, mutated)
    const r = await runAcceptance(file, mu.file ?? DEFAULT_FILE)
    // 受入が写しをこの中身で差し替えたという記録（結果ファイル）と、候補アーカイブが変異なしの時と同じである事。
    // 記録は「差し替えた」事までで、ホストがその写しを読んだ証明ではない。読んだ事は、該当の検査が落ちる事で確かめる
    const applied = r.result?.runtimeIndexOverride?.sha256 === sha(mutated)
    const sameArchives = JSON.stringify((r.result?.archives ?? []).map((a) => [a.name, a.sha256])) === baseArchives
    let killed = r.exit !== 0 && !r.timedOut && r.result?.ok === false && applied && sameArchives
    const parts = []
    for (const label of LABELS) {
      const f = failedOf(r.result, label)
      const hit = Boolean(f) && f.exit !== 0 && f.failed.includes(mu.expectFail)
      if (!hit) killed = false
      parts.push(`[${label}] ${f ? `${f.passed}/${f.total} exit ${f.exit}、該当の検査 ${hit ? '不合格（期待どおり）' : '合格のまま'}` : '結果なし'}`)
    }
    console.log(`mutation「${mu.name}」: ${killed ? 'ok（受入が落ちた）' : 'FAIL（受入が検知しなかった）'} 受入 exit ${r.exit} ${parts.join(' ')} 写しの差し替えの記録 ${applied ? 'ok' : 'FAIL'}、候補アーカイブ ${sameArchives ? '変異なしと同じ' : 'FAIL（変わった）'}`)
    console.log(`  期待する不合格: ${mu.expectFail}`)
    if (!killed) { ok = false; console.log(r.tail) }
  }
} finally {
  killTree(current)
  removeTmp()
}
const untouched = [...originals].every(([f, s]) => readFileSync(sourceOf(f), 'utf8') === s)
console.log(`build 出力は未変更: ${untouched ? 'ok' : 'FAIL'}`)
if (!untouched) ok = false
// 実際に存在しない事を確かめる
const removed = !existsSync(TMP)
console.log(`一時ディレクトリの削除: ${removed ? 'ok（存在しない）' : 'FAIL（残っている）'}`)
if (!removed) ok = false
console.log(`\nmutation result: ${ok ? 'PASS' : 'FAIL'}`)
process.exit(ok ? 0 : 1)
