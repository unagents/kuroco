// 契約 v2 の合成 fixture の共通部（仕様 §6.10 ケース 19）。
// run.mjs がパックを組む時に、各 fixture の本体の前へこのファイルを連結する（パック内の入口は 1 ファイルで自己完結する）。
// 実 SDK・実 API・実資格情報・実アカウントは使わない。イベントの出し方の癖だけを模す。
const record = (key, value) => { ((globalThis.__kurocoV2 ??= {})[key] ??= []).push(value) }
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))

function makeRun(req, signal, body) {
  const queue = []
  const hooks = {}
  let seq = 0
  let done = false
  let stopped = false
  let wakeReader = () => {}
  let wakeStop = () => {}
  const whenStopped = new Promise((ok) => { wakeStop = ok })
  const push = (e) => {
    if (done) return
    if (e.type === 'terminal') done = true
    queue.push({ requestId: req.requestId, seq: seq++, ...e })
    wakeReader()
  }
  // 中断・close・abort を受けたら cancelled で終端し、以後は何も出さない
  const stop = () => {
    if (stopped) return
    stopped = true
    push({ type: 'terminal', status: 'cancelled' })
    wakeStop()
  }
  if (signal) {
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
  }
  async function* events() {
    for (;;) {
      while (queue.length > 0) {
        const e = queue.shift()
        yield e
        if (e.type === 'terminal') return
      }
      await new Promise((ok) => { wakeReader = ok })
    }
  }
  const run = {
    requestId: req.requestId,
    push,
    hooks,
    whenStopped,
    drained: async () => { while (queue.length > 0) await sleep(1) },
    // 失効で窓口が戻ってから中断が届くまでの間を待ってから判定する
    halted: async () => { await sleep(5); return stopped },
  }
  Promise.resolve().then(() => body(run)).catch(() => stop())
  return {
    events: events(),
    interrupt: async () => { stop() },
    close: async () => { stop() },
    answerQuestion: async (reply) => { if (hooks.deliver) hooks.deliver(reply) },
  }
}

const plugin = (body) => ({
  create(deps) {
    return {
      async probe() { return { available: true } },
      async start(req, signal) { return makeRun(req, signal, (run) => body(run, deps, req, signal)) },
    }
  },
})
