const ADAPTER_ID = 'synthetic-alpha'
const ADAPTER_VERSION = '2.0.0'

/**
 * input.scenario で挙動を選ぶ:
 *  ok | echo | approval | missing-terminal | duplicate-terminal | throw-midway
 *  | start-throw | invalid-event | wait（interrupt/abort/close まで待つ）
 */
export default {
  create(deps) {
    deps.log({ level: 'debug', message: `create ${ADAPTER_ID}@${ADAPTER_VERSION}` })
    return {
      async probe(req) {
        if (req && req.settings && req.settings.simulateUnavailable === true) {
          return { available: false, reason: 'synthetic-unavailable' }
        }
        return { available: true }
      },
      async start(req, signal) {
        const scenario = (req.input && req.input.scenario) || 'ok'
        if (scenario === 'start-throw') throw new Error('synthetic start failure')
        return makeHandle(deps, req, signal, scenario)
      },
    }
  },
}

function makeHandle(deps, req, signal, scenario) {
  const stats = { interrupts: 0, closes: 0 }
  let wake
  const woken = new Promise((r) => { wake = r })
  if (signal) {
    if (signal.aborted) wake('abort')
    else signal.addEventListener('abort', () => wake('abort'), { once: true })
  }
  let seq = 0
  const ev = (e) => ({ requestId: req.requestId, seq: seq++, ...e })

  async function* gen() {
    switch (scenario) {
      case 'ok':
        yield ev({ type: 'output', text: `hello from ${ADAPTER_ID}@${ADAPTER_VERSION} model=${req.modelId}` })
        yield ev({ type: 'terminal', status: 'completed' })
        return
      case 'echo':
        yield ev({ type: 'output', text: String(req.input.text) })
        yield ev({ type: 'terminal', status: 'completed' })
        return
      case 'approval': {
        const approvalId = `${req.requestId}-a1`
        yield ev({ type: 'approval', approvalId, summary: 'synthetic approval' })
        const d = deps.requestApproval
          ? await deps.requestApproval({ requestId: req.requestId, approvalId, summary: 'synthetic approval' }, signal)
          : { approved: false }
        yield ev({ type: 'output', text: d.approved ? 'approved' : 'denied' })
        yield ev({ type: 'terminal', status: 'completed' })
        return
      }
      case 'missing-terminal':
        yield ev({ type: 'output', text: 'no terminal follows' })
        return
      case 'duplicate-terminal':
        yield ev({ type: 'output', text: 'dup' })
        yield ev({ type: 'terminal', status: 'completed' })
        yield ev({ type: 'terminal', status: 'completed' })
        yield ev({ type: 'output', text: 'after terminal' })
        return
      case 'throw-midway':
        yield ev({ type: 'output', text: 'before throw' })
        throw new Error('synthetic midway failure')
      case 'invalid-event':
        yield ev({ type: 'output', text: 'valid' })
        yield { type: 'bogus', requestId: req.requestId, seq: seq++ }
        return
      case 'wait':
        yield ev({ type: 'output', text: 'waiting' })
        await woken
        yield ev({ type: 'terminal', status: 'cancelled' })
        return
      default:
        throw new Error(`unknown scenario: ${scenario}`)
    }
  }

  const handle = {
    events: gen(),
    async interrupt() { stats.interrupts++; wake('interrupt') },
    async close() { stats.closes++; wake('close') },
    stats,
  }
  if (scenario === 'echo' || scenario === 'wait') {
    handle.send = async () => {}
  }
  return handle
}
