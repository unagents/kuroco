import assert from 'node:assert/strict'
import {
  negotiateStart,
  type AnswerResult, type ApprovalDecision, type ApprovalRequestV2, type HostRunHandleV2, type ModeCapabilityV2,
  type PluginRunHandleV2, type RunEventV2,
} from '@kuroco/contract/dist/src/internal.js'
import { createRunV2, type RunV2Options } from '../src/run2.js'

/**
 * 契約 v2（仕様 §6.10）の試験。合成のプラグインだけを使う（実 SDK・実資格情報なし）。
 * 試験名の先頭の番号は §6.10 のケース番号。
 */

type Obj = Record<string, unknown>
type Level = 'none' | 'optional' | 'required'

const tests: [string, () => Promise<void>][] = []
const test = (name: string, fn: () => Promise<void>): void => { tests.push([name, fn]) }

export async function runV2Tests(): Promise<number> {
  let failed = 0
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok - v2: ${name}`) } catch (e) {
      failed++
      console.log(`not ok - v2: ${name}\n${e instanceof Error ? (e.stack ?? e.message) : String(e)}`)
    }
  }
  console.log(`v2: ${tests.length - failed}/${tests.length} passed`)
  return failed
}

const RID = 'req-1'
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 1))
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) { if (cond()) return; await tick() }
  throw new Error(`timeout: ${what}`)
}

/** 出力の能力をすべて宣言したモード／何も宣言しないモード（項目名に依らない）。 */
const OUTPUT_ALL: object = new Proxy({}, { get: (_t, k) => (k === 'contextUsage' ? 'used_and_limit' : true) })
const OUTPUT_NONE: object = new Proxy({}, { get: (_t, k) => (k === 'contextUsage' ? 'none' : false) })
const mode = (approval: Level = 'optional', question: Level = 'optional', output: object = OUTPUT_ALL): ModeCapabilityV2 =>
  ({ id: 'chat', send: true, approval, question, output }) as unknown as ModeCapabilityV2

function label(e: RunEventV2): string {
  switch (e.type) {
    case 'state': return `state:${e.state}`
    case 'approval.resolved': return `approval.resolved:${e.resolution}`
    case 'question.resolved': return `question.resolved:${e.resolution}`
    case 'turn.ended': return `turn.ended:${e.result}`
    case 'terminal': return `terminal:${e.status}`
    default: return e.type
  }
}

interface RigOptions {
  requestId?: string
  approval?: Level
  question?: Level
  interaction?: { approval: boolean; question: boolean }
  approve?: (req: ApprovalRequestV2, signal: AbortSignal) => Promise<ApprovalDecision>
  output?: object
  deliver?: (reply: unknown) => void | Promise<void>
  /** 試験側でイベントを読む時（consumer を使う時）は集めない。 */
  noCollect?: boolean
}

/** 合成プラグイン 1 件と、それを包んだ v2 の run。 */
function rig(o: RigOptions = {}) {
  const requestId = o.requestId ?? RID
  const items: unknown[] = []
  let waiter: ((r: IteratorResult<unknown>) => void) | undefined
  let done = false
  let pseq = 0
  const calls = { interrupt: 0, close: 0, delivered: [] as unknown[] }
  const hooks: { deliver?: (reply: unknown) => void | Promise<void>; interrupt?: () => void } = {}
  if (o.deliver) hooks.deliver = o.deliver
  const flush = (): void => {
    if (!waiter) return
    if (items.length > 0) { const w = waiter; waiter = undefined; w({ done: false, value: items.shift() }); return }
    if (done) { const w = waiter; waiter = undefined; w({ done: true, value: undefined }) }
  }
  /** seq・requestId を付けずにそのまま流す。 */
  const raw = (e: unknown): void => { items.push(e); flush() }
  const push = (body: Obj): void => { raw({ requestId, seq: pseq++, ...body }) }
  const endStream = (): void => { done = true; flush() }
  /** 積んだイベントを runtime が読み切るまで待つ（実プラグインが yield した後に窓口を呼ぶ順を模す）。 */
  const drained = (): Promise<void> => until(() => items.length === 0 && waiter !== undefined, 'plugin events drained')
  const iterator: AsyncIterator<unknown> = {
    next: () => new Promise<IteratorResult<unknown>>((r) => { waiter = r; flush() }),
    return: async () => { endStream(); return { done: true, value: undefined } },
  }
  const inner = {
    events: { [Symbol.asyncIterator]: () => iterator },
    send: async (): Promise<void> => {},
    interrupt: async (): Promise<void> => { calls.interrupt++; hooks.interrupt?.() },
    close: async (): Promise<void> => { calls.close++; endStream() },
    answerQuestion: async (reply: unknown): Promise<void> => { await hooks.deliver?.(reply); calls.delivered.push(reply) },
  }
  const opts: RunV2Options = {
    requestId,
    mode: mode(o.approval, o.question, o.output),
    interaction: o.interaction ?? { approval: true, question: true },
    log: () => {},
    onRelease: () => {},
  }
  if (o.approve) opts.approve = o.approve
  const core = createRunV2(opts)
  const handle = core.attach(inner as unknown as PluginRunHandleV2)
  const got: RunEventV2[] = []
  const finished: Promise<void> = o.noCollect ? Promise.resolve() : (async () => { for await (const e of handle.events) got.push(e) })()
  const labels = (): string[] => got.map(label)
  const has = (l: string): boolean => labels().includes(l)
  const end = async (): Promise<void> => { await handle.close(); await finished }
  return { requestId, core, handle, got, calls, hooks, raw, push, endStream, drained, finished, labels, has, end }
}
type Rig = ReturnType<typeof rig>

function seqOk(r: Rig): void {
  r.got.forEach((e, i) => { assert.equal(e.seq, i, `host seq is contiguous from 0: ${r.labels().join(',')}`) })
}
async function failedWith(r: Rig, code: string, category = 'contract'): Promise<void> {
  await r.finished
  const t = r.got.at(-1)
  assert.ok(t && t.type === 'terminal', `last event is terminal: ${r.labels().join(',')}`)
  assert.equal(t.status, 'failed')
  assert.equal(t.failure?.category, category)
  assert.equal(t.failure?.code, code)
  assert.equal(r.got.filter((e) => e.type === 'terminal').length, 1, 'exactly one terminal')
  seqOk(r)
}
const before = (r: Rig, a: string, b: string): void => {
  const l = r.labels()
  assert.ok(l.includes(a) && l.includes(b) && l.indexOf(a) < l.indexOf(b), `${a} before ${b}: ${l.join(',')}`)
}

const ap = (approvalId: string, kind: 'operation' | 'plan' = 'operation', requestId = RID): Obj => ({
  requestId, approvalId, summary: 'run ls', kind,
  operation: { name: 'shell', target: 'ls', input: { known: true, value: { cmd: 'ls' } } },
})
const OPTS = [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]
const QS = [
  { id: 'q1', text: 'pick one', answer: 'single', required: true, options: OPTS },
  { id: 'q2', text: 'pick many', answer: 'multiple', required: false, options: OPTS },
  { id: 'q3', text: 'say', answer: 'text', required: false },
]
async function ask(r: Rig, id = 'qr1', questions: unknown = QS): Promise<void> {
  r.push({ type: 'question.requested', questionRequestId: id, questions })
  await until(() => r.got.some((e) => e.type === 'question.requested' && e.questionRequestId === id), `question ${id}`)
}
const reply = (id: string, answers: Obj[]): never => ({ questionRequestId: id, outcome: 'answered', answers }) as never
const OK1 = (id = 'qr1'): never => reply(id, [{ questionId: 'q1', optionIds: ['a'] }])
const CANCEL = (id = 'qr1'): never => ({ questionRequestId: id, outcome: 'cancelled' }) as never
const code = (a: AnswerResult): string => (a.accepted ? 'accepted' : a.code)
const answersOf = (delivered: unknown): Obj[] => ((delivered as { answers?: Obj[] }).answers ?? [])
const noAnswer = (answers: Obj[], questionId: string): boolean => answers.filter((a) => a['questionId'] === questionId)
  .every((a) => ((a['optionIds'] as unknown[] | undefined)?.length ?? 0) === 0 && ((a['text'] as string | undefined) ?? '') === '')

// ---------- 承認 ----------

test('6.10-2 承認: approved の時だけ許可が返る。denied・取り下げ・失効では許可にならない', async () => {
  for (const [name, approved] of [['approved', true], ['denied', false]] as const) {
    const r = rig({ approve: async () => ({ approved }) })
    assert.equal((await r.core.requestApproval(ap('a1'))).approved, approved)
    await until(() => r.has('state:running'), name)
    assert.deepEqual(r.labels(), ['approval.requested', 'state:waiting_input', `approval.resolved:${name}`, 'state:running'])
    await r.end()
  }
  // 取り下げ（プラグインが signal を abort）
  const box: { s?: AbortSignal } = {}
  const w = rig({ approve: (_q, s) => { box.s = s; return new Promise<ApprovalDecision>(() => {}) } })
  const ac = new AbortController()
  const p = w.core.requestApproval(ap('a1'), ac.signal)
  await until(() => box.s !== undefined, 'window called')
  ac.abort()
  assert.equal((await p).approved, false)
  await until(() => w.has('approval.resolved:withdrawn'), 'withdrawn')
  assert.equal(box.s?.aborted, true, 'host window signal is aborted')
  await w.end()
})

test('6.10-2/5 承認: 中断で失効し、遅れて返った approved: true は捨てる', async () => {
  const late: { go?: (d: ApprovalDecision) => void } = {}
  const r = rig({ approve: () => new Promise<ApprovalDecision>((res) => { late.go = res }) })
  const p = r.core.requestApproval(ap('a1'))
  await until(() => late.go !== undefined, 'window called')
  await r.handle.interrupt()
  assert.equal((await p).approved, false)
  late.go?.({ approved: true })
  await until(() => r.has('approval.resolved:expired'), 'expired')
  await tick()
  assert.equal(r.labels().filter((l) => l.startsWith('approval.resolved')).length, 1)
  assert.equal(r.has('approval.resolved:approved'), false)
  assert.equal(r.calls.interrupt, 1)
  await r.end()
})

test('6.10-11 順序: approval.requested → 窓口の呼び出し → approval.resolved', async () => {
  const seen: string[][] = []
  const box: { r?: Rig } = {}
  const r = rig({
    approve: async () => {
      await until(() => box.r?.has('approval.requested') === true, 'approval.requested reached the host')
      seen.push(box.r?.labels() ?? [])
      return { approved: true }
    },
  })
  box.r = r
  assert.equal((await r.core.requestApproval(ap('a1'))).approved, true)
  await until(() => r.has('approval.resolved:approved'), 'resolved')
  assert.equal(seen.length, 1)
  assert.equal(seen[0]?.some((l) => l.startsWith('approval.resolved')), false, 'window is called before approval.resolved')
  before(r, 'approval.requested', 'approval.resolved:approved')
  await r.end()
})

test('6.10-11 承認: 窓口へは依頼の複製を渡す。ホストが書き換えても、プラグインの依頼と approval.requested は変わらない', async () => {
  type Loose = { summary: string; operation: { target: string; input: { value: { cmd: string } } } }
  const r = rig({
    approve: async (q) => {
      const m = q as unknown as Loose
      m.summary = 'tampered'
      m.operation.target = 'tampered'
      m.operation.input.value.cmd = 'rm -rf /'
      return { approved: true }
    },
  })
  const request = ap('a1')
  assert.equal((await r.core.requestApproval(request)).approved, true)
  await until(() => r.has('approval.resolved:approved'), 'resolved')
  assert.deepEqual(request, ap('a1'), 'the plugin request is not changed by the host window')
  const ev = r.got.find((e) => e.type === 'approval.requested') as unknown as Loose | undefined
  assert.ok(ev, 'approval.requested reached the host')
  assert.equal(ev.summary, 'run ls')
  assert.equal(ev.operation.target, 'ls')
  assert.equal(ev.operation.input.value.cmd, 'ls')
  await r.end()
})

test('6.6 承認: 形の不正な承認依頼は contract / invalid_event で失敗し、窓口は呼ばれない', async () => {
  let called = 0
  const r = rig({ approve: async () => { called++; return { approved: true } } })
  assert.equal((await r.core.requestApproval({ requestId: RID, approvalId: 'a1' })).approved, false)
  await failedWith(r, 'invalid_event')
  await tick()
  assert.equal(called, 0, 'the host window is not called for an invalid request')
  assert.equal(r.has('approval.requested'), false)
})

// ---------- 質問 ----------

test('6.10-3 質問: 単一選択・複数選択・自由記述が選択肢 ID・テキストで届く。省略・空は回答なし', async () => {
  const r = rig()
  await ask(r)
  const res = await r.handle.answerQuestion(reply('qr1', [
    { questionId: 'q1', optionIds: ['a'] }, { questionId: 'q2', optionIds: ['a', 'b'] }, { questionId: 'q3', text: 'hi' },
  ]))
  assert.equal(code(res), 'accepted')
  assert.equal(r.calls.delivered.length, 1)
  const d = r.calls.delivered[0] as { outcome: string; questionRequestId: string }
  assert.equal(d.outcome, 'answered')
  assert.equal(d.questionRequestId, 'qr1')
  const by = (id: string): Obj | undefined => answersOf(d).find((a) => a['questionId'] === id)
  assert.deepEqual(by('q1')?.['optionIds'], ['a'])
  assert.deepEqual(by('q2')?.['optionIds'], ['a', 'b'])
  assert.equal(by('q3')?.['text'], 'hi')
  await r.end()

  for (const answers of [
    [{ questionId: 'q1', optionIds: ['b'] }],
    [{ questionId: 'q1', optionIds: ['b'] }, { questionId: 'q2', optionIds: [] }, { questionId: 'q3', text: '' }],
  ]) {
    const o = rig()
    await ask(o)
    assert.equal(code(await o.handle.answerQuestion(reply('qr1', answers))), 'accepted')
    const got = answersOf(o.calls.delivered[0])
    assert.deepEqual(got.find((a) => a['questionId'] === 'q1')?.['optionIds'], ['b'])
    assert.ok(noAnswer(got, 'q2') && noAnswer(got, 'q3'), `optional questions arrive as no answer: ${JSON.stringify(got)}`)
    await o.end()
  }
})

test('6.10-4 質問の取り消しは回答と区別して届き、回答・承認として扱われない', async () => {
  const r = rig()
  await ask(r)
  assert.equal(code(await r.handle.answerQuestion(CANCEL())), 'accepted')
  assert.equal((r.calls.delivered[0] as { outcome: string }).outcome, 'cancelled')
  assert.equal(answersOf(r.calls.delivered[0]).length, 0)
  await until(() => r.has('question.resolved:cancelled'), 'cancelled')
  assert.equal(r.has('question.resolved:answered'), false)
  assert.equal(r.labels().some((l) => l.startsWith('approval.')), false)
  await r.end()
})

test('6.10-5 中断後・ターン終了後・終端後・close 後の応答は回答にならない（question_expired）', async () => {
  const closers: [string, (r: Rig) => Promise<void>][] = [
    ['interrupt', async (r) => { await r.handle.interrupt() }],
    ['turn.ended', async (r) => { r.push({ type: 'turn.ended', result: 'completed' }); await until(() => r.has('turn.ended:completed'), 'turn.ended') }],
    ['terminal', async (r) => { r.push({ type: 'terminal', status: 'completed' }); await r.finished }],
    ['close', async (r) => { await r.handle.close() }],
  ]
  for (const [name, closeIt] of closers) {
    const r = rig()
    await ask(r)
    await closeIt(r)
    assert.equal(code(await r.handle.answerQuestion(OK1())), 'question_expired', name)
    assert.equal(code(await r.handle.answerQuestion(CANCEL())), 'question_expired', name)
    assert.equal(r.calls.delivered.length, 0, name)
    await r.end()
    assert.equal(r.has('question.resolved:answered'), false, name)
    assert.equal(r.labels().filter((l) => l === 'question.resolved:expired').length, 1, name)
  }
})

test('6.10-5 解決済みの質問は、ターン終了・終端・close の後も question_already_resolved', async () => {
  for (const first of [OK1(), CANCEL()]) {
    const r = rig()
    await ask(r)
    assert.equal(code(await r.handle.answerQuestion(first)), 'accepted')
    r.push({ type: 'turn.ended', result: 'completed' })
    await until(() => r.has('turn.ended:completed'), 'turn.ended')
    assert.equal(code(await r.handle.answerQuestion(OK1())), 'question_already_resolved')
    r.push({ type: 'terminal', status: 'completed' })
    await r.finished
    assert.equal(code(await r.handle.answerQuestion(OK1())), 'question_already_resolved')
    await r.handle.close()
    assert.equal(code(await r.handle.answerQuestion(OK1())), 'question_already_resolved')
    assert.equal(r.calls.delivered.length, 1)
    assert.equal(r.has('question.resolved:expired'), false)
  }
})

test('6.10-6 別 run の ID・未知の ID への応答は question_unknown。別 run の状態は変わらない', async () => {
  const r1 = rig()
  const r2 = rig({ requestId: 'req-2' })
  await ask(r1, 'qr1')
  await ask(r2, 'qr2')
  assert.equal(code(await r1.handle.answerQuestion(OK1('qr2'))), 'question_unknown')
  assert.equal(code(await r1.handle.answerQuestion(OK1('nope'))), 'question_unknown')
  assert.equal(code(await r1.handle.answerQuestion(42 as never)), 'question_unknown')
  assert.equal(code(await r1.handle.answerQuestion({ outcome: 'cancelled' } as never)), 'question_unknown')
  assert.equal(r1.calls.delivered.length + r2.calls.delivered.length, 0)
  assert.equal(code(await r2.handle.answerQuestion(OK1('qr2'))), 'accepted')
  assert.equal(code(await r1.handle.answerQuestion(OK1('qr1'))), 'accepted')
  assert.equal(r1.calls.delivered.length, 1)
  assert.equal(r2.calls.delivered.length, 1)
  await r1.end()
  await r2.end()
})

test('6.10-7 二重応答の 2 回目は question_already_resolved。プラグインへは 1 回だけ届く', async () => {
  const r = rig()
  await ask(r)
  assert.equal(code(await r.handle.answerQuestion(OK1())), 'accepted')
  assert.equal(code(await r.handle.answerQuestion(OK1())), 'question_already_resolved')
  assert.equal(code(await r.handle.answerQuestion(CANCEL())), 'question_already_resolved')
  assert.equal(r.calls.delivered.length, 1)
  await r.end()
  // 同時の 2 件
  const c = rig({ deliver: () => tick() })
  await ask(c)
  const both = await Promise.all([c.handle.answerQuestion(OK1()), c.handle.answerQuestion(OK1())])
  assert.deepEqual(both.map(code).sort(), ['accepted', 'question_already_resolved'])
  assert.equal(c.calls.delivered.length, 1)
  await c.end()
  assert.equal(c.labels().filter((l) => l.startsWith('question.resolved')).length, 1)
})

test('6.10-8 不正な回答は question_invalid_answer。run は失敗しない。複数に当たる時は §6.4 の順', async () => {
  const bad: [string, Obj[]][] = [
    ['未知の質問 ID', [{ questionId: 'q1', optionIds: ['a'] }, { questionId: 'zz', optionIds: ['a'] }]],
    ['質問 ID の重複', [{ questionId: 'q1', optionIds: ['a'] }, { questionId: 'q1', optionIds: ['b'] }]],
    ['未知の選択肢 ID', [{ questionId: 'q1', optionIds: ['zz'] }]],
    ['選択肢 ID の重複', [{ questionId: 'q1', optionIds: ['a'] }, { questionId: 'q2', optionIds: ['a', 'a'] }]],
    ['単一選択への複数回答', [{ questionId: 'q1', optionIds: ['a', 'b'] }]],
    ['必須の不足', []],
    ['必須の空回答', [{ questionId: 'q1', optionIds: [] }]],
    ['型違い（選択にテキスト）', [{ questionId: 'q1', text: 'a' }]],
    ['型違い（自由記述に選択肢）', [{ questionId: 'q1', optionIds: ['a'] }, { questionId: 'q3', optionIds: ['a'] }]],
    ['型違い（optionIds が配列でない）', [{ questionId: 'q1', optionIds: 'a' }]],
  ]
  const r = rig()
  await ask(r)
  for (const [name, answers] of bad) {
    assert.equal(code(await r.handle.answerQuestion(reply('qr1', answers))), 'question_invalid_answer', name)
  }
  assert.equal(code(await r.handle.answerQuestion({ questionRequestId: 'qr1', outcome: 'maybe' } as never)), 'question_invalid_answer')
  assert.equal(r.calls.delivered.length, 0)
  assert.equal(r.labels().some((l) => l.startsWith('terminal') || l.startsWith('question.resolved')), false, 'run keeps going')
  // 優先順: 未知の ID > 解決済み・失効 > 不正な回答
  assert.equal(code(await r.handle.answerQuestion(reply('nope', []))), 'question_unknown')
  assert.equal(code(await r.handle.answerQuestion(OK1())), 'accepted')
  assert.equal(code(await r.handle.answerQuestion(reply('qr1', []))), 'question_already_resolved')
  await ask(r, 'qr2')
  await r.handle.interrupt()
  assert.equal(code(await r.handle.answerQuestion(reply('qr2', []))), 'question_expired')
  await r.end()
})

test('6.10-18 受理した回答の受け渡しでプラグインが失敗すると question_delivery_failed、run は失敗で終端', async () => {
  const r = rig({ deliver: () => { throw new Error('boom') } })
  await ask(r)
  assert.equal(code(await r.handle.answerQuestion(OK1())), 'question_delivery_failed')
  await failedWith(r, 'answer_question_failed', 'run')
  before(r, 'question.resolved:expired', 'terminal:failed')
  assert.equal(r.has('question.resolved:answered'), false)
  assert.equal(code(await r.handle.answerQuestion(OK1())), 'question_expired')
})

// ---------- 契約違反 ----------

test('6.10-9 未知の type・未知の項目・宣言と食い違うイベント・相関の違反を拒否し、contract の失敗で終端', async () => {
  const a = rig()
  a.push({ type: 'mystery' })
  await failedWith(a, 'invalid_event')
  const b = rig()
  b.push({ type: 'notice', level: 'info', code: 'x', text: 't', extra: 1 })
  await failedWith(b, 'invalid_event')
  assert.equal(b.got.length, 1, 'the violating event is not delivered')
  const c = rig({ output: OUTPUT_NONE })
  c.push({ type: 'message.delta', messageId: 'm1', blockIndex: 0, block: 'text', textDelta: 'x' })
  await failedWith(c, 'capability_violation')
  assert.equal(c.got.length, 1)

  const called = { type: 'tool.called', callId: 'c1', name: 'Bash', input: { known: false } }
  const fin = { type: 'tool.finished', callId: 'c1', outcome: 'succeeded', output: { known: false } }
  const block = { type: 'message.block', messageId: 'm1', blockIndex: 0, block: 'text', text: 'x' }
  const cases: [string, Obj[]][] = [
    ['tool.finished に対応する tool.called が無い', [fin]],
    ['tool.finished が 2 回', [called, fin, fin]],
    ['callId の再利用', [called, called]],
    ['確定後の message.delta', [block, { type: 'message.delta', messageId: 'm1', blockIndex: 0, block: 'text', textDelta: 'y' }]],
    ['message.block の重複', [block, block]],
    ['未知の parentCallId', [{ ...block, parentCallId: 'nope' }]],
    ['started より前の task', [{ type: 'task', taskId: 't1', phase: 'updated' }]],
    ['ended の後の task', [{ type: 'task', taskId: 't1', phase: 'started' }, { type: 'task', taskId: 't1', phase: 'ended', result: { known: true, value: 'completed' } }, { type: 'task', taskId: 't1', phase: 'updated' }]],
    ['pending でない質問の withdrawn', [{ type: 'question.resolved', questionRequestId: 'nope', resolution: 'withdrawn' }]],
  ]
  for (const [name, events] of cases) {
    const r = rig()
    for (const e of events) r.push(e)
    await failedWith(r, 'event_correlation_invalid')
    assert.equal(r.got.length, events.length, `${name}: only the valid events before the violation are delivered`)
  }

  const s = rig()
  s.push({ type: 'state', state: 'running' })
  s.raw({ requestId: RID, seq: 5, type: 'state', state: 'idle' })
  await failedWith(s, 'seq_gap')
  const q = rig()
  q.raw({ requestId: 'other', seq: 0, type: 'state', state: 'running' })
  await failedWith(q, 'request_id_mismatch')
  const m = rig()
  m.push({ type: 'state', state: 'running' })
  m.endStream()
  await failedWith(m, 'missing_terminal', 'run')
})

test('6.10-10 契約違反の code: request_id_reused・question_request_invalid・plugin_event_forbidden', async () => {
  const a = rig({ approve: async () => ({ approved: true }) })
  assert.equal((await a.core.requestApproval(ap('a1'))).approved, true)
  assert.equal((await a.core.requestApproval(ap('a1'))).approved, false)
  await failedWith(a, 'request_id_reused')

  const b = rig()
  await ask(b, 'qr1')
  assert.equal(code(await b.handle.answerQuestion(OK1())), 'accepted')
  b.push({ type: 'question.requested', questionRequestId: 'qr1', questions: QS })
  await failedWith(b, 'request_id_reused')

  const invalid: [string, unknown][] = [
    ['質問 0 件', []],
    ['選択肢 0 件', [{ id: 'q1', text: 't', answer: 'single', required: true, options: [] }]],
    ['質問 ID の重複', [QS[2], QS[2]]],
    ['選択肢 ID の重複', [{ id: 'q1', text: 't', answer: 'multiple', required: true, options: [OPTS[0], OPTS[0]] }]],
  ]
  for (const [name, questions] of invalid) {
    const r = rig()
    r.push({ type: 'question.requested', questionRequestId: 'qr1', questions })
    await failedWith(r, 'question_request_invalid')
    assert.equal(r.has('question.requested'), false, name)
  }

  const forbidden: Obj[] = [
    { type: 'approval.requested', approvalId: 'a1', kind: 'operation', summary: 's', operation: { name: 'shell', input: { known: false } } },
    { type: 'approval.resolved', approvalId: 'a1', resolution: 'approved' },
    { type: 'question.resolved', questionRequestId: 'qr1', resolution: 'answered' },
    { type: 'question.resolved', questionRequestId: 'qr1', resolution: 'cancelled' },
    { type: 'question.resolved', questionRequestId: 'qr1', resolution: 'expired' },
    { type: 'state', state: 'waiting_input' },
  ]
  for (const e of forbidden) {
    const r = rig()
    await ask(r)
    r.push(e)
    await failedWith(r, 'plugin_event_forbidden')
    // pending の要求は、終端より前に expired で閉じる（§6.6）
    before(r, 'question.resolved:expired', 'terminal:failed')
    assert.equal(r.labels().filter((l) => l.startsWith('approval.') || l === 'question.resolved:answered' || l === 'question.resolved:cancelled').length, 0)
  }

  // 同じ文字列の approvalId と questionRequestId は衝突しない
  const s = rig({ approve: async () => ({ approved: true }) })
  assert.equal((await s.core.requestApproval(ap('same'))).approved, true)
  await ask(s, 'same')
  assert.equal(code(await s.handle.answerQuestion(OK1('same'))), 'accepted')
  assert.equal(s.labels().some((l) => l.startsWith('terminal')), false)
  await s.end()
})

test('6.10-14 応答できない run で窓口を呼ぶ・question.requested を出すプラグインは interaction_violation', async () => {
  const shapes: RigOptions[] = [
    { approval: 'none', question: 'none' },
    { approval: 'optional', question: 'optional', interaction: { approval: false, question: false } },
  ]
  for (const shape of shapes) {
    let windowCalls = 0
    const a = rig({ ...shape, approve: async () => { windowCalls++; return { approved: true } } })
    assert.equal((await a.core.requestApproval(ap('a1'))).approved, false)
    await failedWith(a, 'interaction_violation')
    assert.equal(windowCalls, 0, 'host window is not called')
    assert.equal(a.labels().some((l) => l.startsWith('approval.')), false)
    const q = rig(shape)
    q.push({ type: 'question.requested', questionRequestId: 'qr1', questions: QS })
    await failedWith(q, 'interaction_violation')
    assert.equal(q.has('question.requested'), false)
  }
})

test('6.10-14/15 応答できない run: 道具は denied、notice が届き、質問・承認は別の出力に変換されない', async () => {
  const r = rig({ approval: 'none', question: 'none' })
  const events: Obj[] = [
    { type: 'tool.called', callId: 'c1', name: 'Bash', input: { known: true, value: { cmd: 'rm -rf x' } } },
    { type: 'tool.finished', callId: 'c1', outcome: 'denied', output: { known: false } },
    { type: 'notice', level: 'warn', code: 'approval_unavailable', text: 'approval is not available' },
    { type: 'notice', level: 'warn', code: 'question_unavailable', text: 'question is not available' },
  ]
  for (const e of events) r.push(e)
  await until(() => r.got.length === events.length, 'events')
  assert.deepEqual(r.got.map(({ requestId: _r, seq: _s, ...rest }) => rest), events)
  assert.equal(code(await r.handle.answerQuestion(OK1())), 'question_unsupported')
  await r.end()
  assert.equal(r.labels().some((l) => l.startsWith('approval.') || l.startsWith('question.') || l.startsWith('message.')), false)
})

// ---------- 出力と状態 ----------

test('6.10-16 不明の表現: 取得できない入力・結果・上限は known: false のまま届く', async () => {
  const r = rig()
  const events: Obj[] = [
    { type: 'tool.called', callId: 'c1', name: 'Bash', input: { known: false } },
    { type: 'tool.finished', callId: 'c1', outcome: 'succeeded', output: { known: false } },
    { type: 'context.usage', scope: 'current_context', usedTokens: { known: true, value: 1200 }, limitTokens: { known: false } },
  ]
  for (const e of events) r.push(e)
  await until(() => r.got.length === events.length, 'events')
  assert.deepEqual(r.got.map(({ requestId: _r, seq: _s, ...rest }) => rest), events)
  await r.end()
  for (const badEvent of [
    { type: 'tool.called', callId: 'c1', name: 'Bash', input: null },
    { type: 'tool.finished', callId: 'c1', outcome: 'succeeded', output: '' },
    { type: 'context.usage', scope: 'current_context', usedTokens: { known: true, value: 1 }, limitTokens: 0 },
  ]) {
    const b = rig()
    if (badEvent.type === 'tool.finished') b.push({ type: 'tool.called', callId: 'c1', name: 'Bash', input: { known: false } })
    b.push(badEvent)
    await failedWith(b, 'invalid_event')
  }
})

test('6.10-17 状態: turn.ended の後は idle。waiting_input と復帰の running は runtime が出す', async () => {
  const r = rig()
  r.push({ type: 'state', state: 'running' })
  await ask(r)
  await until(() => r.has('state:waiting_input'), 'waiting_input')
  assert.deepEqual(r.labels(), ['state:running', 'question.requested', 'state:waiting_input'])
  assert.equal(code(await r.handle.answerQuestion(OK1())), 'accepted')
  r.push({ type: 'turn.ended', result: 'failed', failure: { category: 'run', code: 'tool_crashed', message: 'm' } })
  r.push({ type: 'state', state: 'idle' })
  await until(() => r.has('state:idle'), 'idle')
  assert.deepEqual(r.labels(), [
    'state:running', 'question.requested', 'state:waiting_input', 'question.resolved:answered', 'state:running', 'turn.ended:failed', 'state:idle',
  ])
  const te = r.got.find((e) => e.type === 'turn.ended')
  assert.ok(te && te.type === 'turn.ended')
  assert.equal(te.failure?.category, 'run')
  seqOk(r)
  await r.end()

  // 2 件が pending の間は waiting_input は 1 回。0 件へ戻った時に running
  const two = rig()
  await ask(two, 'qr1')
  await ask(two, 'qr2')
  assert.equal(code(await two.handle.answerQuestion(OK1('qr1'))), 'accepted')
  await until(() => two.has('question.resolved:answered'), 'first resolved')
  assert.equal(two.has('state:running'), false)
  assert.equal(code(await two.handle.answerQuestion(CANCEL('qr2'))), 'accepted')
  await until(() => two.has('state:running'), 'running')
  assert.equal(two.labels().filter((l) => l === 'state:waiting_input').length, 1)
  await two.end()

  const bad = rig()
  bad.push({ type: 'turn.ended', result: 'failed' })
  await failedWith(bad, 'invalid_event')
})

test('6.10-11 順序: 閉じた要求の expired が turn.ended・terminal より前。withdrawn はそのまま届く。seq は 0 からの連番', async () => {
  const box: { r?: Rig } = {}
  const r = rig({
    approve: async () => ({ approved: true }),
    deliver: () => { assert.equal(box.r?.labels().some((l) => l.startsWith('question.resolved')), false, 'delivered before question.resolved') },
  })
  box.r = r
  r.push({ type: 'state', state: 'running' })
  assert.equal((await r.core.requestApproval(ap('a1'))).approved, true)
  await ask(r, 'qr1')
  assert.equal(code(await r.handle.answerQuestion(OK1('qr1'))), 'accepted')
  await until(() => r.has('question.resolved:answered'), 'answered')
  await ask(r, 'qr2')
  r.push({ type: 'question.resolved', questionRequestId: 'qr2', resolution: 'withdrawn' })
  await until(() => r.has('question.resolved:withdrawn'), 'withdrawn')
  assert.equal(code(await r.handle.answerQuestion(OK1('qr2'))), 'question_expired')
  await ask(r, 'qr3')
  r.push({ type: 'turn.ended', result: 'completed' })
  await until(() => r.has('turn.ended:completed'), 'turn.ended')
  before(r, 'question.resolved:expired', 'turn.ended:completed')
  await ask(r, 'qr4')
  r.push({ type: 'terminal', status: 'completed' })
  await r.finished
  const l = r.labels()
  assert.equal(l.at(-1), 'terminal:completed')
  assert.equal(l.at(-2), 'question.resolved:expired')
  assert.equal(l.filter((x) => x === 'question.resolved:expired').length, 2)
  assert.equal(r.calls.delivered.length, 1)
  seqOk(r)
  assert.ok(r.got.length > 12, 'runtime inserted events, so host seq differs from plugin seq')
})

// ---------- 起動前の照合 ----------

const neg = (request: Obj, contractVersion: number, m: unknown, hasApprovalWindow = false): string => {
  const r = negotiateStart({ request, contractVersion, mode: m, hasApprovalWindow } as unknown as Parameters<typeof negotiateStart>[0])
  return r.ok ? 'ok' : r.code
}
const V1_MODE = { id: 'chat', send: true }

test('6.10-12/20/21 契約版の照合: host_contract_unsupported と、読める版の時の通過', async () => {
  assert.equal(neg({}, 2, mode()), 'host_contract_unsupported', '旧ホスト（hostContractVersions なし）× v2 プラグイン')
  assert.equal(neg({ hostContractVersions: [1] }, 2, mode()), 'host_contract_unsupported')
  assert.equal(neg({ hostContractVersions: [2] }, 1, V1_MODE, true), 'host_contract_unsupported', 'v1 プラグイン × [2] だけのホスト')
  assert.equal(neg({}, 1, V1_MODE, true), 'ok')
  assert.equal(neg({ hostContractVersions: [1, 2] }, 1, V1_MODE, true), 'ok')
  assert.equal(neg({ hostContractVersions: [1, 2] }, 2, mode(), true), 'ok')
  for (const hv of [[], [0], [1.5], '2', [2, 'x']]) {
    assert.equal(neg({ hostContractVersions: hv }, 2, mode()), 'invalid_start_request')
  }
})

test('6.10-13 interaction の不一致: interaction_unavailable・interaction_mismatch・output_capability_missing', async () => {
  const hv = { hostContractVersions: [2] }
  assert.equal(neg({ ...hv, interaction: { approval: false, question: true } }, 2, mode('required', 'optional')), 'interaction_unavailable')
  assert.equal(neg({ ...hv, interaction: { approval: false, question: false } }, 2, mode('optional', 'required')), 'interaction_unavailable')
  assert.equal(neg(hv, 2, mode('required', 'none'), false), 'interaction_unavailable', 'interaction 省略時は窓口の有無')
  assert.equal(neg({ ...hv, interaction: { approval: true, question: false } }, 2, mode('optional', 'optional'), false), 'interaction_mismatch')
  assert.equal(neg({ ...hv, interaction: { approval: false, question: false }, requiredOutput: { contextUsage: 'used_and_limit' } }, 2, mode('optional', 'optional', OUTPUT_NONE)), 'output_capability_missing')
  assert.equal(neg({ ...hv, interaction: { approval: false, question: false }, requiredOutput: { contextUsage: 'used' } }, 2, mode('optional', 'optional')), 'ok')
  assert.equal(neg({ ...hv, interaction: { approval: true, question: true } }, 2, mode('required', 'required'), true), 'ok')
  // 優先順: 契約版 > interaction_unavailable > interaction_mismatch > output_capability_missing
  assert.equal(neg({ interaction: { approval: false, question: false } }, 2, mode('required', 'required')), 'host_contract_unsupported')
  assert.equal(neg({ ...hv, interaction: { approval: true, question: false }, requiredOutput: { contextUsage: 'used' } }, 2, mode('optional', 'required', OUTPUT_NONE), false), 'interaction_unavailable')
  assert.equal(neg({ ...hv, interaction: { approval: true, question: false }, requiredOutput: { contextUsage: 'used' } }, 2, mode('optional', 'optional', OUTPUT_NONE), false), 'interaction_mismatch')
  for (const it of [{ approval: true }, { approval: 'yes', question: false }, { approval: true, question: false, extra: 1 }, 'all']) {
    assert.equal(neg({ ...hv, interaction: it }, 2, mode(), true), 'invalid_start_request')
  }
})

// ---------- 6.10-19: 3 種の合成 fixture と 1 つのホスト consumer ----------

interface View { text: string; tools: string[]; progress: string[]; context: string; approvals: string[]; questions: number; states: string[]; final: string }

/** ホスト consumer。イベントの type だけで表示・制御する（プラグイン名の分岐も生の SDK イベントも無い）。 */
async function consume(h: HostRunHandleV2, interruptOn?: string): Promise<View> {
  const view: View = { text: '', tools: [], progress: [], context: '', approvals: [], questions: 0, states: [], final: '' }
  for await (const e of h.events) {
    if (interruptOn !== undefined && e.type === interruptOn) void h.interrupt()
    switch (e.type) {
      case 'message.block': if (e.block === 'text') view.text += e.text; break
      case 'tool.called': view.tools.push(`${e.name}(${e.input.known ? JSON.stringify(e.input.value) : '?'})`); break
      case 'tool.finished': view.tools.push(`${e.callId}:${e.outcome}:${e.output.known ? e.output.value : '?'}`); break
      case 'task': view.progress.push(`${e.taskId}:${e.phase}`); break
      case 'context.usage': view.context = `${e.usedTokens.known ? e.usedTokens.value : '?'}/${e.limitTokens.known ? e.limitTokens.value : '?'}`; break
      case 'approval.requested': view.approvals.push(e.kind); break
      case 'question.requested': {
        view.questions++
        const answers = e.questions.map((q) => (q.answer === 'text' ? { questionId: q.id, text: 'blue' } : { questionId: q.id, optionIds: [q.options[0]?.id ?? ''] }))
        void h.answerQuestion({ questionRequestId: e.questionRequestId, outcome: 'answered', answers })
        break
      }
      case 'state': view.states.push(e.state); break
      case 'terminal': view.final = e.status; break
      default: break
    }
  }
  return view
}

interface Scenario { executed: string[]; run(r: Rig): Promise<void> }
type Fixture = () => Scenario

/** 中断を受けたら cancelled で終端し、以後は何も実行しない。 */
function scenario(body: (r: Rig, s: { executed: string[]; halted: () => Promise<boolean>; whenStopped: Promise<void> }) => Promise<void>): Scenario {
  const executed: string[] = []
  return {
    executed,
    run: async (r) => {
      let stopped = false
      let wake: () => void = () => {}
      const whenStopped = new Promise<void>((res) => { wake = res })
      r.hooks.interrupt = () => { if (!stopped) { stopped = true; r.push({ type: 'terminal', status: 'cancelled' }); wake() } }
      // 失効で窓口が戻ってから中断が届くまでの間を待ってから判定する
      await body(r, { executed, whenStopped, halted: async () => { await tick(); await tick(); return stopped } })
    },
  }
}

/** Claude 相当: 差分つきの本文、要約つきの思考、道具の前の操作承認、上限つきのコンテキスト。 */
const claudeLike: Fixture = () => scenario(async (r, s) => {
  r.push({ type: 'state', state: 'running' })
  r.push({ type: 'message.delta', messageId: 'm1', blockIndex: 0, block: 'text', textDelta: 'Hello ' })
  r.push({ type: 'message.delta', messageId: 'm1', blockIndex: 0, block: 'text', textDelta: 'world' })
  r.push({ type: 'message.block', messageId: 'm1', blockIndex: 0, block: 'text', text: 'Hello world' })
  r.push({ type: 'message.block', messageId: 'm1', blockIndex: 1, block: 'reasoning_summary', text: 'thinking about ls' })
  r.push({ type: 'tool.called', callId: 'c1', name: 'Bash', input: { known: true, value: { cmd: 'ls' } } })
  await r.drained()
  const d = await r.core.requestApproval(ap('toolu_1', 'operation', r.requestId))
  if (await s.halted()) return
  if (d.approved) { s.executed.push('Bash'); r.push({ type: 'tool.finished', callId: 'c1', outcome: 'succeeded', output: { known: true, value: 'ok' } }) }
  else r.push({ type: 'tool.finished', callId: 'c1', outcome: 'denied', output: { known: false } })
  r.push({ type: 'context.usage', scope: 'current_context', usedTokens: { known: true, value: 1200 }, limitTokens: { known: true, value: 200000 } })
  r.push({ type: 'turn.ended', result: 'completed' })
  r.push({ type: 'state', state: 'idle' })
  r.push({ type: 'terminal', status: 'completed' })
})

/** Codex 相当: 計画の承認、進捗、入力・結果を取得できない道具、確定ブロックだけの本文、上限不明のコンテキスト。 */
const codexLike: Fixture = () => scenario(async (r, s) => {
  r.push({ type: 'state', state: 'running' })
  r.push({ type: 'task', taskId: 't1', phase: 'started', summary: 'plan' })
  await r.drained()
  const d = await r.core.requestApproval(ap('plan-1', 'plan', r.requestId))
  if (await s.halted()) return
  r.push({ type: 'task', taskId: 't1', phase: 'updated', summary: d.approved ? 'applying' : 'skipped' })
  r.push({ type: 'tool.called', callId: 'c1', name: 'apply_patch', input: { known: false } })
  if (d.approved) { s.executed.push('apply_patch'); r.push({ type: 'tool.finished', callId: 'c1', outcome: 'succeeded', output: { known: false } }) }
  else r.push({ type: 'tool.finished', callId: 'c1', outcome: 'denied', output: { known: false } })
  r.push({ type: 'task', taskId: 't1', phase: 'ended', result: { known: true, value: 'completed' } })
  r.push({ type: 'message.block', messageId: 'item_1', blockIndex: 0, block: 'text', text: 'done' })
  r.push({ type: 'context.usage', scope: 'current_context', usedTokens: { known: true, value: 900 }, limitTokens: { known: false } })
  r.push({ type: 'turn.ended', result: 'completed' })
  r.push({ type: 'state', state: 'idle' })
  r.push({ type: 'terminal', status: 'completed' })
})

/** JAI 相当: 質問（選択と自由記述）で始まり、回答を使って本文を返す。道具もコンテキストの測定も無い。 */
const jaiLike: Fixture = () => scenario(async (r, s) => {
  r.push({ type: 'state', state: 'running' })
  const answered = new Promise<Obj>((res) => { r.hooks.deliver = (x) => { res(x as Obj) } })
  r.push({ type: 'question.requested', questionRequestId: 'ask-1', questions: [QS[0], QS[2]] })
  const got = await Promise.race([answered, s.whenStopped.then((): Obj => ({}))])
  if (await s.halted()) return
  s.executed.push('answer')
  const parts = answersOf(got).map((a) => (Array.isArray(a['optionIds']) ? (a['optionIds'] as string[]).join('+') : String(a['text'])))
  r.push({ type: 'message.block', messageId: 'msg-1', blockIndex: 0, block: 'text', text: `answer=${parts.join(',')}` })
  r.push({ type: 'turn.ended', result: 'completed' })
  r.push({ type: 'state', state: 'idle' })
  r.push({ type: 'terminal', status: 'completed' })
})

async function play(fixture: Fixture, interruptOn?: string): Promise<{ view: View; executed: string[]; r: Rig }> {
  // 中断の試験では、窓口は失効（signal の abort）まで答えず、失効後に遅れて approved: true を返す（捨てられる事を確かめる）
  const approve = interruptOn === undefined
    ? async (): Promise<ApprovalDecision> => ({ approved: true })
    : (_q: ApprovalRequestV2, signal: AbortSignal): Promise<ApprovalDecision> => new Promise((res) => { signal.addEventListener('abort', () => res({ approved: true })) })
  const r = rig({ noCollect: true, approve })
  const s = fixture()
  const [view] = await Promise.all([consume(r.handle, interruptOn), s.run(r)])
  await r.handle.close()
  return { view, executed: s.executed, r }
}

test('6.10-19 Claude・Codex・JAI 相当の合成 fixture 3 種を同じ consumer で表示・制御できる', async () => {
  const c = await play(claudeLike)
  assert.equal(c.view.text, 'Hello world')
  assert.deepEqual(c.view.tools, ['Bash({"cmd":"ls"})', 'c1:succeeded:ok'])
  assert.equal(c.view.context, '1200/200000')
  assert.deepEqual(c.view.approvals, ['operation'])
  assert.deepEqual(c.view.states, ['running', 'waiting_input', 'running', 'idle'])
  assert.equal(c.view.final, 'completed')
  assert.deepEqual(c.executed, ['Bash'])

  const x = await play(codexLike)
  assert.equal(x.view.text, 'done')
  assert.deepEqual(x.view.tools, ['apply_patch(?)', 'c1:succeeded:?'])
  assert.deepEqual(x.view.progress, ['t1:started', 't1:updated', 't1:ended'])
  assert.equal(x.view.context, '900/?')
  assert.deepEqual(x.view.approvals, ['plan'])
  assert.equal(x.view.final, 'completed')
  assert.deepEqual(x.executed, ['apply_patch'])

  const j = await play(jaiLike)
  assert.equal(j.view.questions, 1)
  assert.equal(j.view.text, 'answer=a,blue')
  assert.deepEqual(j.view.tools, [])
  assert.equal(j.view.context, '')
  assert.deepEqual(j.view.states, ['running', 'waiting_input', 'running', 'idle'])
  assert.equal(j.view.final, 'completed')
  assert.equal(j.r.calls.delivered.length, 1)
})

test('6.10-19 中断: 3 種とも同じ consumer の interrupt で止まり、保留中の操作・回答は実行されない', async () => {
  for (const [name, fixture, on] of [['claude', claudeLike, 'approval.requested'], ['codex', codexLike, 'approval.requested'], ['jai', jaiLike, 'question.requested']] as const) {
    const p = await play(fixture, on)
    assert.equal(p.view.final, 'cancelled', name)
    assert.deepEqual(p.executed, [], name)
    assert.equal(p.r.calls.interrupt, 1, name)
    assert.equal(p.r.calls.delivered.length, 0, name)
  }
})
