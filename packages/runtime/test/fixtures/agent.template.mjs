__IMPORT__
;(globalThis.__kurocoSdkLoads ??= []).push('__TAG__')
const TAG = '__TAG__'
// 試験用の plugin。実行先の代わりに、入力・options・モデル名をそのまま message にする
const make = (model) => defineModel((options) => {
  let aborted = false
  let wake = null
  return {
    async query({ prompt }, context) {
      const out = context.messages(options.resume ?? options.sessionId ?? 'session-' + TAG)
      const inputs = typeof prompt === 'string' ? [{ text: prompt }] : prompt
      let turn = 0
      for await (const input of inputs) {
        turn += 1
        aborted = false
        await out.status({ state: 'running', model })
        if (input.text === 'ask') {
          const toolUseId = 'tool-' + turn
          await out.tool_call({ toolUseId, name: 'Bash', input: { command: 'ls' } })
          const decision = await options.canUseTool('Bash', { command: 'ls' }, { toolUseId })
          if (decision.behavior === 'allow') await out.tool_result({ toolUseId, content: 'listed', isError: false })
          else await out.tool_result({ toolUseId, content: decision.message, isError: true, outcome: 'denied' })
        }
        if (input.text === 'wait' && !aborted) await new Promise((resolve) => { wake = resolve })
        if (input.text === 'unsupported') await out.notice({ level: 'warn', code: 'unsupported', text: 'sandbox is not supported' })
        if (input.text === 'fail') throw new Error('boom from ' + TAG)
        if (aborted) { await out.result({ type: 'interrupted' }); continue }
        await out.assistant_block({ messageId: 'm' + turn, index: 0, block: 'text', text: [TAG, model, options.cwd ?? '', input.text].join('|') })
        await out.result({ type: 'success', finalText: input.text })
      }
    },
    async abort() {
      aborted = true
      if (wake) { const w = wake; wake = null; w() }
    },
  }
})
__EXPORTS__
