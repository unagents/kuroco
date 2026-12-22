// Claude 相当: 差分つきの本文、要約つきの思考、道具の前の操作承認、上限つきのコンテキスト。
const ID = 'synthetic-claude-like'
;(globalThis.__kurocoLoads ??= []).push(ID)

export default plugin(async (run, deps, req, signal) => {
  run.push({ type: 'state', state: 'running' })
  run.push({ type: 'message.delta', messageId: 'm1', blockIndex: 0, block: 'text', textDelta: 'Hello ' })
  run.push({ type: 'message.delta', messageId: 'm1', blockIndex: 0, block: 'text', textDelta: 'world' })
  run.push({ type: 'message.block', messageId: 'm1', blockIndex: 0, block: 'text', text: 'Hello world' })
  run.push({ type: 'message.block', messageId: 'm1', blockIndex: 1, block: 'reasoning_summary', text: 'thinking about ls' })
  run.push({ type: 'tool.called', callId: 'c1', name: 'Bash', input: { known: true, value: { cmd: 'ls' } } })
  await run.drained()
  const d = await deps.requestApproval({
    requestId: req.requestId, approvalId: 'toolu_1', summary: 'run ls', kind: 'operation',
    operation: { name: 'shell', target: 'ls', input: { known: true, value: { cmd: 'ls' } } },
  }, signal)
  record('decisions', `${req.requestId}:${d.approved === true}`)
  if (await run.halted()) return
  if (d.approved === true) {
    record('executed', `${req.requestId}:Bash`)
    run.push({ type: 'tool.finished', callId: 'c1', outcome: 'succeeded', output: { known: true, value: 'ok' } })
  } else run.push({ type: 'tool.finished', callId: 'c1', outcome: 'denied', output: { known: false } })
  run.push({ type: 'context.usage', scope: 'current_context', usedTokens: { known: true, value: 1200 }, limitTokens: { known: true, value: 200000 } })
  run.push({ type: 'turn.ended', result: 'completed' })
  run.push({ type: 'state', state: 'idle' })
  run.push({ type: 'terminal', status: 'completed' })
})
