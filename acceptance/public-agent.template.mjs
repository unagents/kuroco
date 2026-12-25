import { defineModel } from '__CONTRACT_URL__'
// 新しい公開 I/F の独立受入で使う合成 plugin。実行先の代わりに、入力に応じた message をそのまま出す。
const make = (model) => defineModel((options) => {
  let aborted = false
  let wake = null
  return {
    async query({ prompt }, context) {
      const out = context.messages(options.resume ?? options.sessionId ?? 'session-public')
      const inputs = typeof prompt === 'string' ? [{ text: prompt }] : prompt
      let turn = 0
      for await (const input of inputs) {
        turn += 1
        aborted = false
        await out.status({ state: 'running', model })
        if (input.text === 'kinds') {
          // 9 種の message を 1 回ずつ出す（status は上で出した。result は最後）。maxTurns は finalText で返す
          await out.user_message({ text: 'hi', from: { kind: 'web', id: 'c1' }, queued: false })
          await out.assistant_block({ messageId: 'm' + turn, index: 0, block: 'thinking', text: 'hmm', thinkingTokens: 3 })
          await out.tool_call({ toolUseId: 'k-' + turn, name: 'Bash', input: { command: 'ls' } })
          await out.tool_result({ toolUseId: 'k-' + turn, content: null, isError: false, backgrounded: true })
          await out.task({ taskId: 'task-' + turn, phase: 'started', summary: 's' })
          await out.context({ totalTokens: 10, percentage: 1.5, windowTokens: 200000 })
          await out.notice({ level: 'info', code: 'c', text: 't' })
          await out.result({ type: 'success', finalText: String(options.maxTurns), usage: { contextTokens: null, contextWindow: 200000 } })
          continue
        }
        if (input.text === 'wait' && !aborted) await new Promise((resolve) => { wake = resolve })
        if (aborted) { await out.result({ type: 'aborted' }); continue }
        await out.assistant_block({ messageId: 'm' + turn, index: 0, block: 'text', text: model + '|' + input.text })
        await out.result({ type: 'success', finalText: input.text })
      }
    },
    async abort() {
      aborted = true
      if (wake) { const w = wake; wake = null; w() }
    },
  }
})
const p = make('model_p')
const q = make('model_q')
export { p as 'Model P', q as 'Model Q' }
