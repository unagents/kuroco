// #5 の受入。候補アーカイブ（contract / runtime の tgz）を作り、repo の外に置いた
// ホストを Node と Bun 単体実行ファイルで実行する。合成パック2版は 127.0.0.1 の
// 試験用 HTTPS から取得し、ストアも repo の外に置く。先に `npm run build` が要る。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { makeTar, packEntries, startServer } from '../packages/runtime/dist/test/util.js'
import { PUBLIC_CONTRACT_EXPORTS, publicAsset } from './public-asset.mjs'

const ROOT = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
// KUROCO_ACCEPT_ART: 出力先を変える（変異確認が既定の artifacts/ を上書きしないために使う）。相対パスは実行時の cwd から解決する。
const ART_OVERRIDE = process.env.KUROCO_ACCEPT_ART
// 絶対パスに解決して使う。その場所に残っている古い候補（*.tgz）と結果ファイルだけを先に消す（ほかの file は消さない）。
const ART = ART_OVERRIDE ? resolve(ART_OVERRIDE) : join(ROOT, 'artifacts')
// 時限: 子プロセスが終わらない時は止めて失敗にする（ホストの hang を受入の hang にしない）
// 数でない値・0 以下・setTimeout の上限（2^31-1 ms）を超える値は拒否する（NaN や大きすぎる値では setTimeout がすぐ発火する）
const MAX_TIMER_MS = 2147483647
function msEnv(name, def) {
  const raw = process.env[name]
  if (raw === undefined) return def
  // 受けるのは 10 進の整数（数字だけ）。空文字・小数・符号つき・0x10・1e3 は拒否する
  const n = /^[0-9]+$/.test(raw) ? Number(raw) : NaN
  if (!Number.isFinite(n) || n <= 0 || n > MAX_TIMER_MS) {
    console.error(`FAILED: ${name} は 1 以上 ${MAX_TIMER_MS} 以下の 10 進の整数（ms、数字だけ）で指定する（指定された値: ${JSON.stringify(raw)}）`)
    process.exit(1)
  }
  return n
}
const STEP_TIMEOUT_MS = msEnv('KUROCO_ACCEPT_STEP_TIMEOUT_MS', 300000)
const HOST_TIMEOUT_MS = msEnv('KUROCO_ACCEPT_HOST_TIMEOUT_MS', 180000)
// ホスト（host.mjs）の中の時限。KUROCO_ACCEPT 経由でホストへ渡す
const HOST_STEP_TIMEOUT_MS = msEnv('KUROCO_ACCEPT_HOST_STEP_TIMEOUT_MS', 10000)
const HOST_QUIET_MS = msEnv('KUROCO_ACCEPT_QUIET_MS', 2000)
const HOST_PENDING_WINDOW_MS = msEnv('KUROCO_ACCEPT_PENDING_WINDOW_MS', 500)
// 対象は実行中の host の os・cpu。runtime は指定しない（Node と Bun 単体実行ファイルの両方で start できる形）。
const T = { os: process.platform, cpu: process.arch }
const PACKS = [['1.0.0', ['synthetic-alpha']], ['2.0.0', ['synthetic-alpha', 'synthetic-beta']]]
const sha = (b) => createHash('sha256').update(b).digest('hex')

// 子プロセスは別のプロセスグループで動かし、時限切れ・中断・終了の時は子孫ごと止める
const active = new Set()
let OUT
function killTree(c) {
  if (!c?.pid) return
  // leader が終わった後（reap 済み）は、group に誰か残っている時だけ止める。空の group（ESRCH）には何も送らない
  if (c.exitCode !== null || c.signalCode !== null) {
    try { process.kill(-c.pid, 0) } catch { return }
    try { process.kill(-c.pid, 'SIGKILL') } catch { /* 確かめた後に終わった */ }
    return
  }
  try { process.kill(-c.pid, 'SIGKILL') } catch { try { c.kill('SIGKILL') } catch { /* 既に終わっている */ } }
}
// どの経路で終わっても（失敗・時限切れ・中断・例外）、動いている子孫を止めて repo の外の作業場所を消す
process.on('exit', () => {
  for (const c of active) killTree(c)
  if (OUT && process.env.KUROCO_ACCEPT_KEEP !== '1') {
    try { rmSync(OUT, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { /* 消せない時は残る */ }
  }
})
// 子は別のプロセスグループなので、端末や親からのシグナルは子へ届かない。ここで受けて、exit の処理で子孫を止める
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  process.on(sig, () => { console.error(`中断（${sig}）: 子プロセスを止めて終わる`); process.exit(code) })
}

function sh(cmd, args, opts = {}) {
  const { timeoutMs = STEP_TIMEOUT_MS, ...rest } = opts
  return new Promise((res) => {
    const c = spawn(cmd, args, { ...rest, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    active.add(c)
    let out = ''
    let err = ''
    let settled = false
    const finish = (code, note = '', timedOut = false) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      killTree(c) // 終わった後に残った子孫があれば止める
      active.delete(c)
      res({ code, out, err: err + note, timedOut })
    }
    // 時限切れ: 子孫ごと止める。孫が pipe を持ち続けても待たないよう stdout・stderr を閉じ、close を待たずに結果を返す
    const timer = setTimeout(() => {
      killTree(c)
      c.stdout.destroy()
      c.stderr.destroy()
      finish(-2, `\ntimeout: ${cmd} が ${timeoutMs} ms で終わらず、子孫ごと止めた`, true)
    }, timeoutMs)
    c.stdout.on('data', (d) => { out += d })
    c.stderr.on('data', (d) => { err += d })
    c.on('error', (e) => finish(-1, String(e)))
    c.on('close', (code) => finish(code))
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
const RESULT_NAME = 'acceptance-result.json'
const fail = (msg) => { console.error(`FAILED: ${msg}`); process.exit(1) }
if (!ART_OVERRIDE) rmSync(ART, { recursive: true, force: true })
else if (existsSync(ART)) {
  if (!statSync(ART).isDirectory()) fail(`KUROCO_ACCEPT_ART（${ART}）がディレクトリではない`)
  // 消すのは通常の file だけ。同じ名前のディレクトリなどは消さず、候補としても数えない
  for (const d of readdirSync(ART, { withFileTypes: true })) {
    if (d.name === RESULT_NAME && !d.isFile()) fail(`${join(ART, RESULT_NAME)} が通常の file ではない（結果を書けない）`)
    if (d.isFile() && (d.name.endsWith('.tgz') || d.name === RESULT_NAME)) rmSync(join(ART, d.name), { force: true })
  }
}
mkdirSync(ART, { recursive: true })
await must('npm pack', 'npm', ['pack', '-w', '@kuroco/contract', '-w', '@kuroco/runtime', '--pack-destination', ART], { cwd: ROOT })
const tgzNames = readdirSync(ART, { withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith('.tgz')).map((d) => d.name).sort()
if (tgzNames.length !== 2) { console.error(`expected 2 tgz, got ${tgzNames.join(', ')}`); process.exit(1) }
const archives = tgzNames.map((name) => {
  const buf = readFileSync(join(ART, name))
  return { name, sha256: sha(buf), bytes: buf.length }
})
const pkgVersion = (p) => JSON.parse(readFileSync(join(ROOT, 'packages', p, 'package.json'), 'utf8')).version
const sourceSha = await must('git rev-parse', 'git', ['rev-parse', 'HEAD'], { cwd: ROOT })
const dirty = (await must('git status', 'git', ['status', '--porcelain'], { cwd: ROOT })) !== ''

// 2. repo の外の作業場所
OUT = realpathSync(mkdtempSync(join(tmpdir(), 'kuroco-accept-')))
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
// 新しい公開 I/F（kuroco）の独立受入のホスト。旧 API の host.mjs とは別の file・別のプロセスで動かす
copyFileSync(join(ROOT, 'acceptance', 'host-public.mjs'), join(HOST, 'host-public.mjs'))
// KUROCO_ACCEPT_RUNTIME_INDEX: 変異確認用。repo の外へ入れた runtime の写し（HOST の node_modules）の index.js だけを、
// 指定したファイルの中身で差し替える。repo の build 出力と候補アーカイブは変えない。結果ファイルに差し替えた事を記録する。
let runtimeIndexOverride
if (process.env.KUROCO_ACCEPT_RUNTIME_INDEX) {
  // KUROCO_ACCEPT_RUNTIME_FILE: 差し替える対象の file 名（dist/src の直下。省略時は index.js）
  const overrideFile = process.env.KUROCO_ACCEPT_RUNTIME_FILE ?? 'index.js'
  if (!/^[A-Za-z0-9_-]+\.js$/.test(overrideFile)) { console.error(`FAILED: KUROCO_ACCEPT_RUNTIME_FILE は dist/src 直下の .js の名前で指定する（指定された値: ${JSON.stringify(overrideFile)}）`); process.exit(1) }
  const installed = join(HOST, 'node_modules', '@kuroco', 'runtime', 'dist', 'src', overrideFile)
  if (!existsSync(installed)) { console.error(`FAILED: runtime の写しに ${installed} が無い`); process.exit(1) }
  const buf = readFileSync(process.env.KUROCO_ACCEPT_RUNTIME_INDEX)
  writeFileSync(installed, buf)
  // 記録するのは、書き込んだ後に写しから読み戻した中身の sha
  const back = readFileSync(installed)
  if (sha(back) !== sha(buf)) { console.error(`FAILED: ${installed} を読み戻した中身が、差し替えに使った file と違う`); process.exit(1) }
  runtimeIndexOverride = { sha256: sha(back), bytes: back.length, file: overrideFile }
}

// 3. 試験用 HTTPS と合成パック2版
const server = await startServer()
const caFile = join(OUT, 'ca.pem')
writeFileSync(caFile, server.ca)
const shas = {}
const versions = PACKS.map(([version, pluginIds]) => {
  const tgz = gzipSync(makeTar(packEntries(version, T)))
  server.routes.set(`/acc/${version}.tar.gz`, { body: tgz })
  shas[version] = sha(tgz)
  return { version, target: T, archive: `${version}.tar.gz`, sha256: shas[version], pluginIds }
})
server.routes.set('/acc/versions.json', { body: JSON.stringify({ schemaVersion: 1, versions }) })
const versionListUrl = `${server.origin}/acc/versions.json`

// 3b. 自己完結の形を確かめる合成パック4形（a: bundle / b: パック内相対 import / c-missing・c-inpack: bare import）
const DEP = 'kuroco-synth-dep'
const DEP_SRC = `export const depValue = () => '${DEP}:ok'\n`
const DEP_PKG = JSON.stringify({ name: DEP, version: '0.0.0', type: 'module', main: 'index.mjs', exports: './index.mjs' })
const depFiles = (base) => [
  { path: `${base}/node_modules/${DEP}/package.json`, data: DEP_PKG },
  { path: `${base}/node_modules/${DEP}/index.mjs`, data: DEP_SRC },
]
// c-inpack の別形: 直下に index を置かず、package.json の exports か main だけが dist/index.js を指す依存
const DEP_EXPORTS = 'kuroco-synth-dep-exportsonly'
const DEP_MAIN = 'kuroco-synth-dep-mainonly'
const distDepFiles = (base, name, pkg) => [
  { path: `${base}/node_modules/${name}/package.json`, data: JSON.stringify({ name, version: '0.0.0', type: 'module', ...pkg }) },
  { path: `${base}/node_modules/${name}/dist/index.js`, data: DEP_SRC },
]
const entrySrc = (id, importLine) => [
  importLine,
  `const ID = '${id}'`,
  // ロード検知のマーカー（入口の本体が評価された回数を host が数える）
  ';(globalThis.__kurocoLoads ??= []).push(ID)',
  'export default {',
  '  create() {',
  '    return {',
  '      async probe() { return { available: true } },',
  '      async start(req) {',
  '        let seq = 0',
  '        const ev = (e) => ({ requestId: req.requestId, seq: seq++, ...e })',
  '        async function* gen() {',
  "          yield ev({ type: 'output', text: `${ID} dep=${depValue()}` })",
  "          yield ev({ type: 'terminal', status: 'completed' })",
  '        }',
  '        return { events: gen(), async interrupt() {}, async close() {} }',
  '      },',
  '    }',
  '  },',
  '}',
  '',
].join('\n')
// a は実際に bundle する（依存を node_modules に置いた作業場所で bun build し、出力だけをパックへ入れる）
const SHAPE_SRC = join(OUT, 'shape-src')
mkdirSync(join(SHAPE_SRC, 'node_modules', DEP), { recursive: true })
writeFileSync(join(SHAPE_SRC, 'package.json'), JSON.stringify({ name: 'kuroco-shape-src', private: true, type: 'module' }))
writeFileSync(join(SHAPE_SRC, 'node_modules', DEP, 'package.json'), DEP_PKG)
writeFileSync(join(SHAPE_SRC, 'node_modules', DEP, 'index.mjs'), DEP_SRC)
writeFileSync(join(SHAPE_SRC, 'entry.mjs'), entrySrc('shape-bundle', `import { depValue } from '${DEP}'`))
await must('bun build (bundle shape)', 'bun', ['build', 'entry.mjs', '--target=node', '--format=esm', '--outfile=bundled.mjs'], { cwd: SHAPE_SRC })
const bundled = readFileSync(join(SHAPE_SRC, 'bundled.mjs'), 'utf8')
if (/from\s*['"]kuroco-synth-dep/.test(bundled)) { console.error('bundle shape still has a bare import'); process.exit(1) }
const SHAPES = [
  { id: 'shape-bundle', version: '10.0.1', kind: 'a-bundle', expect: 'completed', entry: bundled, extra: [] },
  { id: 'shape-relative', version: '10.0.2', kind: 'b-relative', expect: 'completed', entry: entrySrc('shape-relative', `import { depValue } from './node_modules/${DEP}/index.mjs'`), extra: depFiles('plugins/shape') },
  { id: 'shape-bare-missing', version: '10.0.3', kind: 'c-missing', expect: 'load-failed', entry: entrySrc('shape-bare-missing', "import { depValue } from 'kuroco-synth-missing-dep'"), extra: [] },
  { id: 'shape-bare-inpack', version: '10.0.4', kind: 'c-inpack', expect: 'record', entry: entrySrc('shape-bare-inpack', `import { depValue } from '${DEP}'`), extra: depFiles('plugins/shape') },
  { id: 'shape-bare-exportsonly', version: '10.0.5', kind: 'c-inpack-exportsonly', expect: 'record', entry: entrySrc('shape-bare-exportsonly', `import { depValue } from '${DEP_EXPORTS}'`), extra: distDepFiles('plugins/shape', DEP_EXPORTS, { exports: { '.': './dist/index.js' } }) },
  { id: 'shape-bare-mainonly', version: '10.0.6', kind: 'c-inpack-mainonly', expect: 'record', entry: entrySrc('shape-bare-mainonly', `import { depValue } from '${DEP_MAIN}'`), extra: distDepFiles('plugins/shape', DEP_MAIN, { main: './dist/index.js' }) },
]
const shapeBase = JSON.parse(readFileSync(join(ROOT, 'packages/contract/fixtures/packs/v2.0.0/plugins/alpha/manifest.json'), 'utf8'))
const shapeVersions = SHAPES.map((s) => {
  const manifest = { ...shapeBase, pluginId: s.id, version: s.version, entrypoint: 'plugins/shape/index.mjs', targets: [T] }
  const tgz = gzipSync(makeTar([
    { path: 'index.json', data: JSON.stringify({ schemaVersion: 1, plugins: { [s.id]: 'plugins/shape/manifest.json' } }) },
    { path: 'plugins/shape/manifest.json', data: JSON.stringify(manifest) },
    { path: 'plugins/shape/index.mjs', data: s.entry },
    ...s.extra,
  ]))
  server.routes.set(`/acc/shape-${s.version}.tar.gz`, { body: tgz })
  return { version: s.version, target: T, archive: `shape-${s.version}.tar.gz`, sha256: sha(tgz), pluginIds: [s.id] }
})
server.routes.set('/acc/shapes.json', { body: JSON.stringify({ schemaVersion: 1, versions: shapeVersions }) })
const shapesCfg = {
  versionListUrl: `${server.origin}/acc/shapes.json`,
  expectText: `${DEP}:ok`,
  cases: SHAPES.map(({ id, version, kind, expect }) => ({ id, version, kind, expect })),
}

// 3c. host と異なる対象の成果物（準備・照会はでき、start はコードを読まずに unsupported/target_mismatch）
const FT = { os: T.os === 'linux' ? 'darwin' : 'linux', cpu: T.cpu }
const foreignTgz = gzipSync(makeTar(packEntries('2.0.0', FT)))
server.routes.set('/acc/foreign-2.0.0.tar.gz', { body: foreignTgz })
server.routes.set('/acc/foreign.json', { body: JSON.stringify({ schemaVersion: 1, versions: [{ version: '2.0.0', target: FT, archive: 'foreign-2.0.0.tar.gz', sha256: sha(foreignTgz), pluginIds: ['synthetic-alpha', 'synthetic-beta'] }] }) })
const foreignCfg = { versionListUrl: `${server.origin}/acc/foreign.json`, version: '2.0.0', target: FT, sha256: sha(foreignTgz) }
// 3d. 契約 v2 の合成 fixture（仕様 §6.10 ケース 19）。Claude・Codex・JAI 相当の 3 種を 1 つのパックに入れる
// 各入口は _common.mjs と本体を連結した 1 ファイルで自己完結する
const V2_DIR = join(ROOT, 'acceptance/v2-fixtures')
const V2_COMMON = readFileSync(join(V2_DIR, '_common.mjs'), 'utf8')
const V2_VERSION = '20.0.0'
const V2_PLUGINS = [['claude', 'synthetic-claude-like'], ['codex', 'synthetic-codex-like'], ['jai', 'synthetic-jai-like']]
const v2Mode = { id: 'chat', send: true, approval: 'optional', question: 'optional', output: { messageDelta: true, reasoningSummary: true, toolInput: true, toolOutput: true, task: true, contextUsage: 'used_and_limit' } }
const v2Tgz = gzipSync(makeTar([
  { path: 'index.json', data: JSON.stringify({ schemaVersion: 1, plugins: Object.fromEntries(V2_PLUGINS.map(([d, id]) => [id, `plugins/${d}/manifest.json`])) }) },
  ...V2_PLUGINS.flatMap(([d, id]) => [
    { path: `plugins/${d}/manifest.json`, data: JSON.stringify({ ...shapeBase, pluginId: id, version: V2_VERSION, contractVersion: 2, entrypoint: `plugins/${d}/index.mjs`, capabilities: { ...shapeBase.capabilities, modes: [v2Mode] }, targets: [T] }) },
    { path: `plugins/${d}/index.mjs`, data: [V2_COMMON, readFileSync(join(V2_DIR, `${d}-like.mjs`), 'utf8')].join('\n') },
  ]),
]))
server.routes.set(`/acc/v2-${V2_VERSION}.tar.gz`, { body: v2Tgz })
server.routes.set('/acc/v2.json', { body: JSON.stringify({ schemaVersion: 1, versions: [{ version: V2_VERSION, target: T, archive: `v2-${V2_VERSION}.tar.gz`, sha256: sha(v2Tgz), pluginIds: V2_PLUGINS.map(([, id]) => id) }] }) })
const v2Cfg = { versionListUrl: `${server.origin}/acc/v2.json`, version: V2_VERSION, plugins: V2_PLUGINS.map(([, id]) => id) }

// 3d. 新しい公開 I/F の独立受入で使う合成 agent の配布物（plugin は repo の外へ入れた候補の @kuroco/contract を import する）
const PUBLIC_PATH = '/acc/public/agent-1.0.0.tar.gz'
const pubAsset = publicAsset(HOST)
const pubTgz = gzipSync(makeTar(pubAsset.entries))
server.routes.set(PUBLIC_PATH, { body: pubTgz })
const publicCfg = { url: server.origin + PUBLIC_PATH, sha256: sha(pubTgz), agent: pubAsset.agent, models: pubAsset.models, defaultModel: pubAsset.defaultModel, contractExports: PUBLIC_CONTRACT_EXPORTS }

async function runHost(label, cmd, args, cwd, storeDir, extraEnv = {}) {
  const from = server.hits.length
  const r = await sh(cmd, args, { cwd, timeoutMs: HOST_TIMEOUT_MS, env: { ...process.env, ...extraEnv, KUROCO_ACCEPT: JSON.stringify({ versionListUrl, caFile, storeDir, target: T, shas, shapes: shapesCfg, foreign: foreignCfg, v2: v2Cfg, public: publicCfg, stepTimeoutMs: HOST_STEP_TIMEOUT_MS, quietMs: HOST_QUIET_MS, pendingWindowMs: HOST_PENDING_WINDOW_MS }) } })
  const lines = r.out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return { raw: l } } })
  const checks = lines.filter((l) => 'check' in l)
  const hits = server.hits.slice(from).map((h) => h.path)
  return {
    label,
    exit: r.code,
    timedOut: r.timedOut === true,
    passed: checks.filter((c) => c.ok).length,
    total: checks.length,
    host: lines.find((l) => 'runtime' in l),
    archiveFetches: hits.filter((p) => p.endsWith('.tar.gz')),
    serverHits: hits,
    checks,
    records: lines.filter((l) => 'record' in l),
    stderr: r.err.slice(-2000),
  }
}

// 4. Node
const runs = []
runs.push(await runHost('node', process.execPath, ['host.mjs'], HOST, join(OUT, 'store-node')))
// 公開 singleton は取得許可を差し替えられないので、fixture の CA は process の追加 CA として渡す
runs.push(await runHost('public-node', process.execPath, ['host-public.mjs'], HOST, join(OUT, 'store-public-node'), { NODE_EXTRA_CA_CERTS: caFile }))

// 5. Bun 単体実行ファイル（node_modules の無い場所で実行する）
const bunVersion = await must('bun --version', 'bun', ['--version'])
const bin = join(BIN_DIR, 'kuroco-host')
await must('bun build --compile', 'bun', ['build', '--compile', 'host.mjs', '--outfile', bin], { cwd: HOST })
const binInfo = { bytes: statSync(bin).size, sha256: sha(readFileSync(bin)) }
runs.push(await runHost('bun-standalone', bin, [], RUN_BUN, join(OUT, 'store-bun')))
const binPublic = join(BIN_DIR, 'kuroco-host-public')
await must('bun build --compile (public)', 'bun', ['build', '--compile', 'host-public.mjs', '--outfile', binPublic], { cwd: HOST })
runs.push(await runHost('public-bun-standalone', binPublic, [], RUN_BUN, join(OUT, 'store-public-bun'), { NODE_EXTRA_CA_CERTS: caFile }))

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
  shapes: shapesCfg.cases,
  foreign: foreignCfg,
  ...(runtimeIndexOverride ? { runtimeIndexOverride } : {}),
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
  for (const x of r.records) console.log(`  note ${x.record} ${JSON.stringify(x.detail)}`)
  if (r.exit !== 0 && r.stderr) console.log(`  stderr: ${r.stderr}`)
}
console.log(`\nresult: ${ok ? 'PASS' : 'FAIL'} -> ${ART_OVERRIDE ? join(ART, 'acceptance-result.json') : 'artifacts/acceptance-result.json'}`)
if (process.env.KUROCO_ACCEPT_KEEP === '1') console.log(`kept: ${OUT}`)
else rmSync(OUT, { recursive: true, force: true })
process.exit(ok ? 0 : 1)
