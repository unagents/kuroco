// 新しい公開 I/F だけを使う受入用のホスト。Node でも Bun 単体実行ファイルでも同じこのファイルを使う。
// 候補アーカイブから入れた package の正規入口（@kuroco/runtime・@kuroco/contract）だけを import し、dist の内部 file も repo のソースも参照しない。
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import * as runtimeEntry from '@kuroco/runtime'
import * as contractEntry from '@kuroco/contract'

const { kuroco } = runtimeEntry
const { MESSAGE_KINDS, validateMessage } = contractEntry
const cfg = JSON.parse(process.env.KUROCO_ACCEPT ?? '{}')
const pub = cfg.public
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
function check(name, ok, detail) {
  if (!ok) failed++
  console.log(JSON.stringify({ check: name, ok: !!ok, detail }))
}
if (!Number.isInteger(cfg.stepTimeoutMs) || cfg.stepTimeoutMs <= 0 || cfg.stepTimeoutMs > 2147483647) {
  console.error(`FAILED: KUROCO_ACCEPT の stepTimeoutMs は 1 以上 2147483647 以下の整数（ms）で指定する（指定された値: ${JSON.stringify(cfg.stepTimeoutMs)}）`)
  process.exit(1)
}
const STEP_MS = cfg.stepTimeoutMs
const within = (p, what) => {
  let t
  const limit = new Promise((_, no) => { t = setTimeout(() => no(new Error(`timeout: ${what} did not settle within ${STEP_MS} ms`)), STEP_MS) })
  return Promise.race([p, limit]).finally(() => clearTimeout(t))
}
const codeOf = (e) => (e?.name === 'KurocoError' ? String(e.code) : `not a KurocoError: ${String(e)}`)
const errOf = async (run) => { try { await run() } catch (e) { return codeOf(e) } return 'no error' }
const typed = (code) => code !== 'no error' && !code.startsWith('not a KurocoError')
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
// 1 件の検査。例外と時限切れは、その検査の不合格にする
async function step(name, run) {
  try {
    const r = await within(Promise.resolve().then(run), name)
    check(name, r.ok, r.detail)
  } catch (e) { check(name, false, String(e?.stack ?? e)) }
}
const readAll = async (iterable) => { const out = []; for await (const m of iterable) out.push(m); return out }

const NAME = pub.agent
const manifestPath = join(store, '.kuroco', 'agents.json')
const agentsDir = join(store, '.kuroco', 'agents')
mkdirSync(store, { recursive: true })

await step('public: @kuroco/runtime の実行時 export は kuroco だけで、旧 API（createKuroco）は正規入口に無い', () => {
  const keys = Object.keys(runtimeEntry).sort()
  return { ok: same(keys, ['kuroco']) && !('createKuroco' in runtimeEntry), detail: keys }
})

await step('public: @kuroco/contract の実行時 export は公開として列挙した物だけ', () => {
  const keys = Object.keys(contractEntry).sort()
  return { ok: same(keys, [...pub.contractExports].sort()), detail: keys }
})

await step('public: kuroco は static な入口で、インスタンス化できず凍結されている', () => {
  let code = 'no error'
  try { new kuroco() } catch (e) { code = codeOf(e) }
  return { ok: code === 'not_constructible' && Object.isFrozen(kuroco), detail: { code, frozen: Object.isFrozen(kuroco) } }
})

await step('public: 旧形式の configure（object）は invalid_config で拒否し、何も作らない', async () => {
  const oldPlace = await errOf(async () => { await kuroco.configure({ manifestPath, agentsDir }) })
  const oldAccess = await errOf(async () => { await kuroco.configure({ resolveSourceAccess: () => ({ allowed: true }) }) })
  return { ok: oldPlace === 'invalid_config' && oldAccess === 'invalid_config' && !existsSync(manifestPath), detail: { oldPlace, oldAccess } }
})

await step('public: 既定の配置先は起動時の作業 dir の下の .kuroco', async () => {
  const dir = join(process.cwd(), '.kuroco')
  const clean = !existsSync(dir)
  await kuroco.loadAgent(pub.url, { sha256: pub.sha256 })
  const placed = existsSync(join(dir, 'agents.json')) && existsSync(join(dir, 'agents'))
  const list = kuroco.listAgents()
  await kuroco.removeAgent(NAME)
  if (clean) rmSync(dir, { recursive: true, force: true })
  return { ok: clean && placed && same(list, [NAME]), detail: { dir, clean, placed, list } }
})

await step('public: 指定した baseDir では、sha256 が無い・違う配布物は登録しない', async () => {
  kuroco.configure(store)
  const noSha = await errOf(() => kuroco.loadAgent(pub.url))
  const wrongSha = await errOf(() => kuroco.loadAgent(pub.url, { sha256: '0'.repeat(64) }))
  const after = kuroco.listAgents()
  return { ok: typed(noSha) && typed(wrongSha) && after.length === 0, detail: { noSha, wrongSha, after } }
})

await step('public: loadAgent で登録した agent が agents・listAgents に出て、contextWindow は宣言した model にだけ付く', async () => {
  await kuroco.loadAgent(pub.url, { sha256: pub.sha256 })
  const info = kuroco.agents[NAME]
  const models = info?.models ?? []
  const ok = same(kuroco.listAgents(), [NAME]) && info?.defaultModel === pub.defaultModel && models.length === pub.models.length
    && pub.models.every((want, i) => models[i]?.key === want.key && models[i]?.value === want.value && models[i]?.contextWindow === want.contextWindow && ('contextWindow' in models[i]) === ('contextWindow' in want))
  return { ok, detail: { list: kuroco.listAgents(), info } }
})

await step('public: 指定した baseDir の下の .kuroco に台帳と配置ができる', () => {
  const detail = { manifest: existsSync(manifestPath), agents: existsSync(agentsDir) }
  return { ok: detail.manifest && detail.agents, detail }
})

await step('public: 9 種の message は種別を保って利用側へ届き、maxTurns は plugin へ渡る', async () => {
  const info = kuroco.agents[NAME]
  const agent = await kuroco.createAgent(NAME, { maxTurns: 3 })
  const { query } = agent[info.defaultModel]()
  const got = await readAll(query({ prompt: 'kinds' }))
  const kinds = got.map((m) => m.kind)
  const last = got.at(-1)
  const ok = got.every((m) => validateMessage(m).ok === true) && got.length === MESSAGE_KINDS.length && same([...kinds].sort(), [...MESSAGE_KINDS].sort())
    && last?.kind === 'result' && last.type === 'success' && last.finalText === '3' && last.usage?.contextWindow === 200000
  return { ok, detail: { kinds, last } }
})

await step('public: 実行中の abort で、その query は result.type = aborted で終わる', async () => {
  const agent = await kuroco.createAgent(NAME, {})
  const model = agent['Model Q']()
  const got = []
  let abortError
  for await (const m of model.query({ prompt: 'wait' })) {
    got.push(m)
    if (m.kind === 'status') model.abort().catch((e) => { abortError = String(e) })
  }
  const results = got.filter((m) => m.kind === 'result')
  const last = got.at(-1)
  return { ok: abortError === undefined && results.length === 1 && last?.kind === 'result' && last.type === 'aborted', detail: { kinds: got.map((m) => m.kind), last, abortError } }
})

await step('public: 不正な maxTurns は invalid_options', async () => {
  const codes = []
  for (const bad of [0, -1, 1.5, '3']) codes.push(await errOf(async () => { const agent = await kuroco.createAgent(NAME, { maxTurns: bad }); agent[pub.defaultModel]() }))
  return { ok: codes.every((c) => c === 'invalid_options'), detail: codes }
})

await step('public: removeAgent の後は一覧から消え、createAgent は型付きの失敗になる', async () => {
  await kuroco.removeAgent(NAME)
  const code = await errOf(() => kuroco.createAgent(NAME, {}))
  return { ok: kuroco.listAgents().length === 0 && typed(code), detail: { list: kuroco.listAgents(), code } }
})

process.exit(failed === 0 ? 0 : 1)
