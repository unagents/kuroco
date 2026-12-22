// JAI 相当: 質問（選択と自由記述）で始まり、回答を使って本文を返す。道具もコンテキストの測定も無い。
// input.scenario が 'forbidden' の時は、プラグインが出してはいけない state: waiting_input を出す（契約違反の確認用）。
const ID = 'synthetic-jai-like'
;(globalThis.__kurocoLoads ??= []).push(ID)

const OPTIONS = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]

export default plugin(async (run, deps, req) => {
  run.push({ type: 'state', state: 'running' })
  if (req.input && req.input.scenario === 'forbidden') {
    run.push({ type: 'state', state: 'waiting_input' })
    run.push({ type: 'turn.ended', result: 'completed' })
    run.push({ type: 'state', state: 'idle' })
    run.push({ type: 'terminal', status: 'completed' })
    return
  }
  const answered = new Promise((ok) => { run.hooks.deliver = ok })
  run.push({
    type: 'question.requested', questionRequestId: 'ask-1',
    questions: [
      { id: 'q1', text: 'pick one', answer: 'single', required: true, options: OPTIONS },
      { id: 'q3', text: 'say', answer: 'text', required: false },
    ],
  })
  const got = await Promise.race([answered, run.whenStopped.then(() => undefined)])
  if (await run.halted()) return
  record('delivered', `${req.requestId}:${got ? got.outcome : 'none'}`)
  const answers = got && got.outcome === 'answered' && Array.isArray(got.answers) ? got.answers : []
  const parts = answers.map((a) => (Array.isArray(a.optionIds) ? a.optionIds.join('+') : String(a.text)))
  run.push({ type: 'message.block', messageId: 'msg-1', blockIndex: 0, block: 'text', text: `answer=${parts.join(',')}` })
  run.push({ type: 'turn.ended', result: 'completed' })
  run.push({ type: 'state', state: 'idle' })
  run.push({ type: 'terminal', status: 'completed' })
})
