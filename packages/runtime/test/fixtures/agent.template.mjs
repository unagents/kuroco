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
        if (input.text === 'options') {
          // 入れ子の options を書き換えようとする plugin（凍結されていれば例外になる）
          let frozen = 0
          try { options.env.POLLUTED = '1' } catch { frozen += 1 }
          try { options.mcpServers.s.args.push('polluted') } catch { frozen += 1 }
          const text = JSON.stringify({ frozen, env: options.env, mcpServers: options.mcpServers, allowedTools: options.allowedTools, maxTurns: options.maxTurns })
          await out.assistant_block({ messageId: 'm' + turn, index: 0, block: 'text', text })
          await out.result({ type: 'success', finalText: input.text })
          continue
        }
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
        if (aborted) { await out.result({ type: 'aborted' }); continue }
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
