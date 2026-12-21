// #5 の変異確認。runtime の準備・照会・createAgent にプラグイン入口の import を 1 か所ずつ差し込み、
// 受入（acceptance/run.mjs）が該当の検査で落ちる事を確かめる。
// build 出力（packages/runtime/dist）は読むだけで書き換えない。差し込んだ index.js は一時ディレクトリに作り、
// 受入が repo の外へ入れた runtime の写し（一時ディレクトリの node_modules/@kuroco/runtime）だけを
// 環境変数 KUROCO_ACCEPT_RUNTIME_INDEX で差し替える。候補アーカイブ（tgz）は変異の無い build 出力から作られる。
// 受入の出力先も一時ディレクトリにし、既定の artifacts/ は書き換えない。一時ディレクトリは終わりに消す。
// 先に `npm run build` が要る（`npm run acceptance:mutation` は build してから実行する）。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const SOURCE = join(ROOT, 'packages', 'runtime', 'dist', 'src', 'index.js')
const LABELS = ['node', 'bun-standalone']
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
]

if (!existsSync(SOURCE)) { console.error(`FAILED: ${SOURCE} が無い（先に npm run build）`); process.exit(1) }
const original = readFileSync(SOURCE, 'utf8')
const TMP = mkdtempSync(join(tmpdir(), 'kuroco-mutation-'))

// mutatedIndex を渡すと、受入が入れた runtime の写しの index.js をそのファイルで差し替えて実行する
function runAcceptance(mutatedIndex) {
  const art = mkdtempSync(join(TMP, 'art-'))
  const env = { ...process.env, KUROCO_ACCEPT_ART: art }
  delete env.KUROCO_ACCEPT_RUNTIME_INDEX
  if (mutatedIndex) env.KUROCO_ACCEPT_RUNTIME_INDEX = mutatedIndex
  const r = spawnSync(process.execPath, ['acceptance/run.mjs'], { cwd: ROOT, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600000 })
  const file = join(art, 'acceptance-result.json')
  const result = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
  return { exit: r.status, result, tail: `${(r.stdout ?? '').slice(-1500)}\n${(r.stderr ?? '').slice(-1500)}` }
}
const failedOf = (result, label) => {
  const run = (result?.runs ?? []).find((x) => x.label === label)
  return run ? { exit: run.exit, passed: run.passed, total: run.total, failed: run.checks.filter((c) => !c.ok).map((c) => c.check) } : undefined
}

let ok = true
let baseArchives
try {
  // 0. 変異なしでは通る事（落ちる原因が変異である事の前提）
  const base = runAcceptance()
  const baseOk = base.exit === 0 && base.result?.ok === true && base.result?.runtimeIndexOverride === undefined
  baseArchives = JSON.stringify((base.result?.archives ?? []).map((a) => [a.name, a.sha256]))
  console.log(`baseline（変異なし）: ${baseOk ? 'PASS' : 'FAIL'}${LABELS.map((l) => { const f = failedOf(base.result, l); return f ? ` [${l}] ${f.passed}/${f.total}` : ` [${l}] 結果なし` }).join('')}`)
  if (!baseOk) { ok = false; console.log(base.tail) }

  for (const [i, mu] of MUTATIONS.entries()) {
    const hits = original.match(new RegExp(mu.at.source, 'g')) ?? []
    if (hits.length !== 1) {
      ok = false
      console.log(`mutation「${mu.name}」: FAIL 差し込む場所が ${hits.length} か所（ちょうど 1 か所が要る）`)
      continue
    }
    const mutated = original.replace(mu.at, (s) => mu.make(s))
    const file = join(TMP, `index-mutated-${i}.js`)
    writeFileSync(file, mutated)
    const r = runAcceptance(file)
    // 受入が実際にこの写しを読んだ事（結果ファイルの記録）と、候補アーカイブが変異なしの時と同じである事
    const applied = r.result?.runtimeIndexOverride?.sha256 === sha(mutated)
    const sameArchives = JSON.stringify((r.result?.archives ?? []).map((a) => [a.name, a.sha256])) === baseArchives
    let killed = r.exit !== 0 && r.result?.ok === false && applied && sameArchives
    const parts = []
    for (const label of LABELS) {
      const f = failedOf(r.result, label)
      const hit = Boolean(f) && f.exit !== 0 && f.failed.includes(mu.expectFail)
      if (!hit) killed = false
      parts.push(`[${label}] ${f ? `${f.passed}/${f.total} exit ${f.exit}、該当の検査 ${hit ? '不合格（期待どおり）' : '合格のまま'}` : '結果なし'}`)
    }
    console.log(`mutation「${mu.name}」: ${killed ? 'ok（受入が落ちた）' : 'FAIL（受入が検知しなかった）'} 受入 exit ${r.exit} ${parts.join(' ')} 写しの差し替え ${applied ? 'ok' : 'FAIL'}、候補アーカイブ ${sameArchives ? '変異なしと同じ' : 'FAIL（変わった）'}`)
    console.log(`  期待する不合格: ${mu.expectFail}`)
    if (!killed) { ok = false; console.log(r.tail) }
  }
} finally {
  rmSync(TMP, { recursive: true, force: true })
}
const untouched = readFileSync(SOURCE, 'utf8') === original
console.log(`build 出力は未変更: ${untouched ? 'ok' : 'FAIL'}`)
if (!untouched) ok = false
console.log(`一時ディレクトリの削除: ${existsSync(TMP) ? 'FAIL' : 'ok'}`)
if (existsSync(TMP)) ok = false
console.log(`\nmutation result: ${ok ? 'PASS' : 'FAIL'}`)
process.exit(ok ? 0 : 1)
