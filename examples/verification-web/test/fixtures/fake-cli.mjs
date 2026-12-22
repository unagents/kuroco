// 検証 Web 用の模擬 CLI（stream-json の対話）。本物の CLI は起こさない。候補の試験用 fixture 2 種の動きを 1 つにまとめたもの。
//   発言: ask → can_use_tool（Bash）、question → can_use_tool（AskUserQuestion）、hold → assistant だけ返して result を返さない、他は echo。
//   control_request の interrupt を hold 中に受けたら、中断の result（terminal_reason: aborted_streaming）を返す。
import { createInterface } from 'node:readline'
const out = (v) => process.stdout.write(JSON.stringify(v) + '\n')
const a = process.argv
const sid = a.includes('--resume') ? a[a.indexOf('--resume') + 1] : 'sess-new'
const asst = (t) => out({ type: 'assistant', session_id: sid, message: { id: 'm' + Math.random(), role: 'assistant', content: [{ type: 'text', text: t }] } })
const done = (t) => out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: t })
let holding = false
let req = 0
out({ type: 'system', subtype: 'init', session_id: sid, model: 'm', permissionMode: 'default' })
const rl = createInterface({ input: process.stdin })
rl.on('line', (l) => {
  const v = JSON.parse(l)
  if (v.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: v.request_id, response: { argv: a.slice(2) } } })
    if (v.request?.subtype === 'interrupt' && holding) { holding = false; out({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sid, terminal_reason: 'aborted_streaming' }) }
    return
  }
  if (v.type === 'control_response') {
    const r = v.response?.response ?? {}
    const answers = r.updatedInput?.answers
    asst('got:' + r.behavior + (answers ? ' answers=' + JSON.stringify(answers) : ''))
    return done('got')
  }
  if (v.type !== 'user') return
  const c = v.message.content
  const t = typeof c === 'string' ? c : c.filter((b) => b.type === 'text').map((b) => b.text).join('')
  if (t === 'ask') return out({ type: 'control_request', request_id: 'r-' + ++req, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } })
  if (t === 'question') return out({ type: 'control_request', request_id: 'r-' + ++req, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'どちらにする？', header: '選択', multiSelect: false, options: [{ label: 'A', description: '案 A' }, { label: 'B', description: '案 B' }] }] } } })
  if (t === 'hold') { asst('working'); holding = true; return }
  asst('echo:' + t); done('echo:' + t)
})
rl.on('close', () => process.exit(0))
