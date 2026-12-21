// #5 の受入。候補アーカイブ（contract / runtime の tgz）を作り、repo の外に置いた
// ホストを Node と Bun 単体実行ファイルで実行する。合成パック2版は 127.0.0.1 の
// 試験用 HTTPS から取得し、ストアも repo の外に置く。先に `npm run build` が要る。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { makeTar, packEntries, startServer } from '../packages/runtime/dist/test/util.js'

const ROOT = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
const ART = join(ROOT, 'artifacts')
const T = { os: 'linux', cpu: 'x64', runtime: 'node' }
const PACKS = [['1.0.0', ['synthetic-alpha']], ['2.0.0', ['synthetic-alpha', 'synthetic-beta']]]
const sha = (b) => createHash('sha256').update(b).digest('hex')

function sh(cmd, args, opts = {}) {
  return new Promise((res) => {
    const c = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    c.stdout.on('data', (d) => { out += d })
    c.stderr.on('data', (d) => { err += d })
    c.on('error', (e) => res({ code: -1, out, err: err + String(e) }))
    c.on('close', (code) => res({ code, out, err }))
  })
}
async function must(what, cmd, args, opts) {
  const r = await sh(cmd, args, opts)
  if (r.code !== 0) {
    console.error(`FAILED: ${what} (exit ${r.code})\n${r.out.slice(-2000)}\n${r.err.slice(-2000)}`)
    process.exit(1)
  }
  return r.out.trim()
}

// 1. 候補アーカイブ
rmSync(ART, { recursive: true, force: true })
mkdirSync(ART, { recursive: true })
await must('npm pack', 'npm', ['pack', '-w', '@kuroco/contract', '-w', '@kuroco/runtime', '--pack-destination', ART], { cwd: ROOT })
const tgzNames = readdirSync(ART).filter((n) => n.endsWith('.tgz')).sort()
if (tgzNames.length !== 2) { console.error(`expected 2 tgz, got ${tgzNames.join(', ')}`); process.exit(1) }
const archives = tgzNames.map((name) => {
  const buf = readFileSync(join(ART, name))
  return { name, sha256: sha(buf), bytes: buf.length }
})
const pkgVersion = (p) => JSON.parse(readFileSync(join(ROOT, 'packages', p, 'package.json'), 'utf8')).version
const sourceSha = await must('git rev-parse', 'git', ['rev-parse', 'HEAD'], { cwd: ROOT })
const dirty = (await must('git status', 'git', ['status', '--porcelain'], { cwd: ROOT })) !== ''

// 2. repo の外の作業場所
const OUT = realpathSync(mkdtempSync(join(tmpdir(), 'kuroco-accept-')))
const rel = relative(ROOT, OUT)
if (!rel.startsWith('..') && !isAbsolute(rel)) { console.error('work dir must be outside the repo'); process.exit(1) }
const HOST = join(OUT, 'host')
const BIN_DIR = join(OUT, 'bin')
const RUN_BUN = join(OUT, 'run-bun')
for (const d of [HOST, BIN_DIR, RUN_BUN]) mkdirSync(d)
writeFileSync(join(HOST, 'package.json'), JSON.stringify({ name: 'kuroco-acceptance-host', private: true, type: 'module' }))
await must('npm install (candidate tgz only, offline)', 'npm',
  ['install', '--offline', '--no-audit', '--no-fund', '--no-package-lock', ...tgzNames.map((n) => join(ART, n))], { cwd: HOST })
copyFileSync(join(ROOT, 'acceptance', 'host.mjs'), join(HOST, 'host.mjs'))

// 3. 試験用 HTTPS と合成パック2版
const server = await startServer()
const caFile = join(OUT, 'ca.pem')
writeFileSync(caFile, server.ca)
const shas = {}
const versions = PACKS.map(([version, pluginIds]) => {
  const tgz = gzipSync(makeTar(packEntries(version)))
  server.routes.set(`/acc/${version}.tar.gz`, { body: tgz })
  shas[version] = sha(tgz)
  return { version, target: T, archive: `${version}.tar.gz`, sha256: shas[version], pluginIds }
})
server.routes.set('/acc/versions.json', { body: JSON.stringify({ schemaVersion: 1, versions }) })
const versionListUrl = `${server.origin}/acc/versions.json`

async function runHost(label, cmd, args, cwd, storeDir) {
  const from = server.hits.length
  const r = await sh(cmd, args, { cwd, env: { ...process.env, KUROCO_ACCEPT: JSON.stringify({ versionListUrl, caFile, storeDir, target: T, shas }) } })
  const lines = r.out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return { raw: l } } })
  const checks = lines.filter((l) => 'check' in l)
  const hits = server.hits.slice(from).map((h) => h.path)
  return {
    label,
    exit: r.code,
    passed: checks.filter((c) => c.ok).length,
    total: checks.length,
    host: lines.find((l) => 'runtime' in l),
    archiveFetches: hits.filter((p) => p.endsWith('.tar.gz')),
    serverHits: hits,
    checks,
    stderr: r.err.slice(-2000),
  }
}

// 4. Node
const runs = []
runs.push(await runHost('node', process.execPath, ['host.mjs'], HOST, join(OUT, 'store-node')))

// 5. Bun 単体実行ファイル（node_modules の無い場所で実行する）
const bunVersion = await must('bun --version', 'bun', ['--version'])
const bin = join(BIN_DIR, 'kuroco-host')
await must('bun build --compile', 'bun', ['build', '--compile', 'host.mjs', '--outfile', bin], { cwd: HOST })
const binInfo = { bytes: statSync(bin).size, sha256: sha(readFileSync(bin)) }
runs.push(await runHost('bun-standalone', bin, [], RUN_BUN, join(OUT, 'store-bun')))

await server.close()

const ok = runs.every((r) => r.exit === 0 && r.total > 0 && r.passed === r.total)
const result = {
  ok,
  sourceSha,
  workingTreeDirty: dirty,
  versions: { contract: pkgVersion('contract'), runtime: pkgVersion('runtime') },
  archives,
  environment: { platform: process.platform, arch: process.arch, node: process.versions.node, bun: bunVersion },
  bunStandalone: binInfo,
  workDirOutsideRepo: true,
  runs,
}
writeFileSync(join(ART, 'acceptance-result.json'), `${JSON.stringify(result, null, 2)}\n`)

console.log(`source ${sourceSha}${dirty ? ' (working tree dirty)' : ''}`)
for (const a of archives) console.log(`archive ${a.name} sha256=${a.sha256} bytes=${a.bytes}`)
for (const r of runs) {
  console.log(`\n[${r.label}] ${r.passed}/${r.total} passed, exit ${r.exit}, ${r.host?.runtime ?? 'no runtime line'}`)
  console.log(`  execPath=${r.host?.execPath} main=${r.host?.main}`)
  console.log(`  cwd=${r.host?.cwd} store=${r.host?.storeDir}`)
  console.log(`  archive fetches: ${r.archiveFetches.join(', ')}`)
  for (const c of r.checks) console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.check}${c.ok ? '' : ` ${JSON.stringify(c.detail)}`}`)
  if (r.exit !== 0 && r.stderr) console.log(`  stderr: ${r.stderr}`)
}
console.log(`\nresult: ${ok ? 'PASS' : 'FAIL'} -> artifacts/acceptance-result.json`)
if (process.env.KUROCO_ACCEPT_KEEP === '1') console.log(`kept: ${OUT}`)
else rmSync(OUT, { recursive: true, force: true })
process.exit(ok ? 0 : 1)
