// Codex 相当: 計画の承認、進捗、入力・結果を取得できない道具、確定ブロックだけの本文、上限不明のコンテキスト。
const ID = 'synthetic-codex-like'
;(globalThis.__kurocoLoads ??= []).push(ID)

export default plugin(async (run, deps, req, signal) => {
  run.push({ type: 'state', state: 'running' })
  run.push({ type: 'task', taskId: 't1', phase: 'started', summary: 'plan' })
  await run.drained()
  const d = await deps.requestApproval({
    requestId: req.requestId, approvalId: 'plan_1', summary: 'apply the plan', kind: 'plan',
    operation: { name: 'apply_patch', target: 'workspace', input: { known: false } },
  }, signal)
  record('decisions', `${req.requestId}:${d.approved === true}`)
  if (await run.halted()) return
  run.push({ type: 'task', taskId: 't1', phase: 'updated', summary: d.approved === true ? 'applying' : 'skipped' })
  run.push({ type: 'tool.called', callId: 'c1', name: 'apply_patch', input: { known: false } })
  if (d.approved === true) {
    record('executed', `${req.requestId}:apply_patch`)
    run.push({ type: 'tool.finished', callId: 'c1', outcome: 'succeeded', output: { known: false } })
  } else run.push({ type: 'tool.finished', callId: 'c1', outcome: 'denied', output: { known: false } })
  run.push({ type: 'task', taskId: 't1', phase: 'ended', result: { known: true, value: 'completed' } })
  run.push({ type: 'message.block', messageId: 'item_1', blockIndex: 0, block: 'text', text: 'done' })
  run.push({ type: 'context.usage', scope: 'current_context', usedTokens: { known: true, value: 900 }, limitTokens: { known: false } })
  run.push({ type: 'turn.ended', result: 'completed' })
  run.push({ type: 'state', state: 'idle' })
  run.push({ type: 'terminal', status: 'completed' })
})
