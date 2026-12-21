// #5 の変異確認。build 済みの runtime（packages/runtime/dist/src/index.js）の準備・照会・createAgent に
// プラグイン入口の import を 1 か所ずつ差し込み、受入（acceptance/run.mjs）が該当の検査で落ちる事を確かめる。
// 受入の出力先は一時ディレクトリにし、既定の artifacts/ は書き換えない。終わりに build 出力を元へ戻す。
// 先に `npm run build` が要る（`npm run acceptance:mutation` は build してから実行する）。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const TARGET = join(ROOT, 'packages', 'runtime', 'dist', 'src', 'index.js')
const LABELS = ['node', 'bun-standalone']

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

if (!existsSync(TARGET)) { console.error(`FAILED: ${TARGET} が無い（先に npm run build）`); process.exit(1) }
const original = readFileSync(TARGET, 'utf8')

function runAcceptance() {
  const art = mkdtempSync(join(tmpdir(), 'kuroco-mutation-'))
  try {
    const r = spawnSync(process.execPath, ['acceptance/run.mjs'], {
      cwd: ROOT, env: { ...process.env, KUROCO_ACCEPT_ART: art }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600000,
    })
    const file = join(art, 'acceptance-result.json')
    const result = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
    return { exit: r.status, result, tail: `${(r.stdout ?? '').slice(-1500)}\n${(r.stderr ?? '').slice(-1500)}` }
  } finally {
    rmSync(art, { recursive: true, force: true })
  }
}
const failedOf = (result, label) => {
  const run = (result?.runs ?? []).find((x) => x.label === label)
  return run ? { exit: run.exit, passed: run.passed, total: run.total, failed: run.checks.filter((c) => !c.ok).map((c) => c.check) } : undefined
}

let ok = true
try {
  // 0. 変異なしでは通る事（落ちる原因が変異である事の前提）
  const base = runAcceptance()
  const baseOk = base.exit === 0 && base.result?.ok === true
  console.log(`baseline（変異なし）: ${baseOk ? 'PASS' : 'FAIL'}${LABELS.map((l) => { const f = failedOf(base.result, l); return f ? ` [${l}] ${f.passed}/${f.total}` : ` [${l}] 結果なし` }).join('')}`)
  if (!baseOk) { ok = false; console.log(base.tail) }

  for (const mu of MUTATIONS) {
    const hits = original.match(new RegExp(mu.at.source, 'g')) ?? []
    if (hits.length !== 1) {
      ok = false
      console.log(`mutation「${mu.name}」: FAIL 差し込む場所が ${hits.length} か所（ちょうど 1 か所が要る）`)
      continue
    }
    writeFileSync(TARGET, original.replace(mu.at, (s) => mu.make(s)))
    let r
    try { r = runAcceptance() } finally { writeFileSync(TARGET, original) }
    let killed = r.exit !== 0 && r.result?.ok === false
    const parts = []
    for (const label of LABELS) {
      const f = failedOf(r.result, label)
      const hit = Boolean(f) && f.exit !== 0 && f.failed.includes(mu.expectFail)
      if (!hit) killed = false
      parts.push(`[${label}] ${f ? `${f.passed}/${f.total} exit ${f.exit}、該当の検査 ${hit ? '不合格（期待どおり）' : '合格のまま'}` : '結果なし'}`)
    }
    console.log(`mutation「${mu.name}」: ${killed ? 'ok（受入が落ちた）' : 'FAIL（受入が検知しなかった）'} 受入 exit ${r.exit} ${parts.join(' ')}`)
    console.log(`  期待する不合格: ${mu.expectFail}`)
    if (!killed) { ok = false; console.log(r.tail) }
  }
} finally {
  writeFileSync(TARGET, original)
}
const restored = readFileSync(TARGET, 'utf8') === original
console.log(`build 出力の復元: ${restored ? 'ok' : 'FAIL'}`)
if (!restored) ok = false
console.log(`\nmutation result: ${ok ? 'PASS' : 'FAIL'}`)
process.exit(ok ? 0 : 1)
