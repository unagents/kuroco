// #9: artifacts/acceptance-result.json を読み、期待した環境・ソースで受入が通った事を検査して要約を出す。
// 期待値は環境変数（EXPECT_SHA / EXPECT_PLATFORM / EXPECT_ARCH / EXPECT_NODE / EXPECT_BUN）で渡す。未指定の項目は照合しない。
// 受入そのものは実行しない（先に `npm run acceptance`）。
import { appendFileSync, existsSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const FILE = join(ROOT, 'artifacts', 'acceptance-result.json')
// 各実行（node / bun-standalone）の検査件数の下限。受入の検査項目を増減したらここを合わせる。
const EXPECTED_MIN_CHECKS = 30
const lines = []
const say = (s = '') => lines.push(s)
const flush = () => {
  const text = `${lines.join('\n')}\n`
  process.stdout.write(text)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text)
}

if (!existsSync(FILE)) {
  say('## 受入（linux-acceptance）')
  say('FAIL: artifacts/acceptance-result.json が無い（受入が結果を書く前に止まった。前の工程の出力を見る）')
  flush()
  process.exit(1)
}

const r = JSON.parse(readFileSync(FILE, 'utf8'))
const outside = (p) => {
  if (typeof p !== 'string' || !isAbsolute(p)) return false
  const rel = relative(ROOT, p)
  return rel.startsWith('..') || isAbsolute(rel)
}
const checks = []
const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail })
const expectEq = (name, actual, expected) => {
  if (expected === undefined || expected === '') return
  check(`${name} = ${expected}`, actual === expected, `actual ${actual}`)
}

check('受入の総合結果が ok', r.ok === true)
check('作業ツリーに未 commit の変更が無い', r.workingTreeDirty === false)
expectEq('sourceSha', r.sourceSha, process.env.EXPECT_SHA)
expectEq('platform', r.environment?.platform, process.env.EXPECT_PLATFORM)
expectEq('arch', r.environment?.arch, process.env.EXPECT_ARCH)
expectEq('node', r.environment?.node, process.env.EXPECT_NODE)
expectEq('bun', r.environment?.bun, process.env.EXPECT_BUN)
check('候補アーカイブが 2 件', Array.isArray(r.archives) && r.archives.length === 2)

const runs = Array.isArray(r.runs) ? r.runs : []
for (const label of ['node', 'bun-standalone']) {
  const run = runs.find((x) => x.label === label)
  if (!run) { check(`[${label}] 実行結果がある`, false); continue }
  check(`[${label}] exit 0`, run.exit === 0, `exit ${run.exit}`)
  check(`[${label}] 検査件数が ${EXPECTED_MIN_CHECKS} 件以上`, Number.isInteger(run.total) && run.total >= EXPECTED_MIN_CHECKS, `total ${run.total}`)
  check(`[${label}] 検査が全件合格`, run.total > 0 && run.passed === run.total, `${run.passed}/${run.total}`)
  check(`[${label}] cwd が repo の外`, outside(run.host?.cwd), run.host?.cwd)
  check(`[${label}] ストアが repo の外`, outside(run.host?.storeDir), run.host?.storeDir)
  check(`[${label}] 合成パックを取得した`, Array.isArray(run.archiveFetches) && run.archiveFetches.length > 0)
}
const bunRun = runs.find((x) => x.label === 'bun-standalone')
if (bunRun) check('[bun-standalone] 実行ファイルが repo の外', outside(bunRun.host?.execPath), bunRun.host?.execPath)

// 新しい公開 I/F（kuroco）の独立受入（host-public.mjs）。検査は 10 件
const EXPECTED_MIN_PUBLIC_CHECKS = 10
for (const label of ['public-node', 'public-bun-standalone']) {
  const run = runs.find((x) => x.label === label)
  if (!run) { check(`[${label}] 実行結果がある`, false); continue }
  check(`[${label}] exit 0`, run.exit === 0, `exit ${run.exit}`)
  check(`[${label}] 検査件数が ${EXPECTED_MIN_PUBLIC_CHECKS} 件以上`, Number.isInteger(run.total) && run.total >= EXPECTED_MIN_PUBLIC_CHECKS, `total ${run.total}`)
  check(`[${label}] 検査が全件合格`, run.total > 0 && run.passed === run.total, `${run.passed}/${run.total}`)
  check(`[${label}] cwd が repo の外`, outside(run.host?.cwd), run.host?.cwd)
  check(`[${label}] ストアが repo の外`, outside(run.host?.storeDir), run.host?.storeDir)
}

const ok = checks.every((c) => c.ok)

say('## 受入（linux-acceptance）')
say()
say(`- 結果: ${ok ? 'PASS' : 'FAIL'}`)
say(`- source: \`${r.sourceSha}\`（working tree dirty: ${r.workingTreeDirty}）`)
say(`- 環境: ${r.environment?.platform} ${r.environment?.arch}、Node ${r.environment?.node}、Bun ${r.environment?.bun}`)
say(`- 版: contract ${r.versions?.contract}、runtime ${r.versions?.runtime}`)
for (const a of r.archives ?? []) say(`- 候補アーカイブ ${a.name}: sha256 \`${a.sha256}\`、${a.bytes} bytes`)
if (r.bunStandalone) say(`- Bun 単体実行ファイル: sha256 \`${r.bunStandalone.sha256}\`、${r.bunStandalone.bytes} bytes`)
say()
say('| 実行 | 合格 | exit | runtime | execPath | cwd | アーカイブ取得 |')
say('|---|---|---|---|---|---|---|')
for (const run of runs) {
  say(`| ${run.label} | ${run.passed}/${run.total} | ${run.exit} | ${run.host?.runtime ?? '-'} | \`${run.host?.execPath ?? '-'}\` | \`${run.host?.cwd ?? '-'}\` | ${run.archiveFetches?.length ?? 0} 回 |`)
}
say()
for (const run of runs) {
  const failed = (run.checks ?? []).filter((c) => !c.ok)
  for (const c of failed) say(`- FAIL [${run.label}] ${c.check} ${JSON.stringify(c.detail)}`)
  for (const x of run.records ?? []) say(`- 記録のみ [${run.label}] ${x.record} ${JSON.stringify(x.detail)}`)
  if (run.exit !== 0 && run.stderr) say(`- stderr [${run.label}]: ${JSON.stringify(run.stderr)}`)
}
say()
say('### この結果の検査')
for (const c of checks) say(`- ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.ok || c.detail === undefined ? '' : `（${c.detail}）`}`)
flush()
process.exit(ok ? 0 : 1)
