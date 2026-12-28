import assert from 'node:assert/strict'
import {
  KurocoError, MESSAGE_KINDS, defineModel, isModelExport, validateAssetManifest, validateMessage,
  type CanUseTool, type Message, type MessageWriter, type Options, type PromptBlock, type PromptInput,
} from '../src/internal.js'
import * as pub from '../src/index.js'
import { runAll, test } from './harness.js'

/** checkOptions の返す値は入れ子の素の object も prototype 無し。比較用に通常の object へ写す（関数・class の instance は参照のまま）。 */
function plain(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x: unknown) => plain(x))
  if (typeof v !== 'object' || v === null || Object.getPrototypeOf(v) !== null) return v
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(v)) out[k] = plain((v as Record<string, unknown>)[k])
  return out
}

const collect = async (it: AsyncIterable<Message>): Promise<Message[]> => { const out: Message[] = []; for await (const m of it) out.push(m); return out }
const codeOf = (e: unknown): string => (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'KurocoError' ? String((e as { code?: unknown }).code) : `not a KurocoError: ${String(e)}`)
async function rejects(run: () => unknown, code: string): Promise<void> {
  let err: unknown
  let threw = false
  try { await run() } catch (e) { err = e; threw = true }
  assert.ok(threw, `expected ${code}, but nothing was thrown`)
  assert.equal(codeOf(err), code)
}
const call = (w: MessageWriter, kind: string, body: unknown): Promise<void> => (w as unknown as Record<string, (b: unknown) => Promise<void>>)[kind]!(body)
function channel<T>(): AsyncIterable<T> & { push(v: T): void; close(): void } {
  const items: T[] = []
  let closed = false
  let wake: (() => void) | undefined
  return {
    push(v: T) { items.push(v); wake?.() },
    close() { closed = true; wake?.() },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (items.length > 0) { yield items.shift() as T; continue }
        if (closed) return
        await new Promise<void>((r) => { wake = r })
      }
    },
  }
}

const VALID: Record<string, Record<string, unknown>> = {
  user_message: { text: 'hi', from: { kind: 'web', id: 'c1' }, queued: false, attachments: [{ id: 'a1', name: 'f.txt' }] },
  assistant_block: { messageId: 'm1', index: 0, block: 'thinking', text: 'hmm', thinkingTokens: 3 },
  tool_call: { toolUseId: 't1', name: 'Bash', input: { command: 'ls' } },
  tool_result: { toolUseId: 't1', content: null, isError: false, backgrounded: true },
  task: { taskId: 'k1', phase: 'started', summary: 's' },
  status: { state: 'waiting_ask', permissionMode: 'default', record: true },
  context: { totalTokens: 10, percentage: 1.5, windowTokens: 200000 },
  result: { type: 'error', error: { code: 'E_X', message: 'm' }, usage: { contextTokens: null, contextWindow: 200000 }, signal: null },
  notice: { level: 'info', code: 'c', text: 't' },
}
const INVALID: Record<string, unknown[]> = {
  user_message: [{ text: 'hi', queued: false }, { text: 1, from: { kind: 'web' }, queued: false }, { text: 'hi', from: {}, queued: false }, { text: 'hi', from: { kind: 'web' }, queued: false, attachments: [{}] }],
  assistant_block: [{ messageId: '', index: 0, block: 'text', text: '' }, { messageId: 'm', index: -1, block: 'text', text: '' }, { messageId: 'm', index: 0, block: 'image', text: '' }, { messageId: 'm', index: 0, block: 'text' }],
  tool_call: [{ toolUseId: 't', name: 'Bash' }, { toolUseId: 't', name: '', input: {} }],
  tool_result: [{ toolUseId: 't', content: 'x' }, { toolUseId: 't', content: 'x', isError: false, outcome: 'timeout' }, { toolUseId: 't', content: 'x', isError: false, backgrounded: false }],
  task: [{ taskId: 'k', phase: 'done' }, { phase: 'started' }],
  status: [{ state: 'busy' }, { state: 'running', cause: 'input' }, {}],
  context: [{ totalTokens: -1, percentage: 0 }, { totalTokens: 1 }],
  result: [{ type: 'ok' }, { type: 'error', error: { code: '', message: 'm' } }, { type: 'success', usage: { contextTokens: 1 } }, { type: 'success', finalText: 1 }],
  notice: [{ level: 'fatal', code: 'c', text: 't' }, { level: 'info', code: '', text: 't' }],
}

test('framework: defineModel の export だけが印を持つ', () => {
  const exp = defineModel(() => ({ async query() {}, async abort() {} }))
  assert.equal(isModelExport(exp), true)
  assert.equal(isModelExport((): unknown => ({ query() {}, abort() {} })), false)
  assert.equal(isModelExport(undefined), false)
  assert.equal(isModelExport({}), false)
})

test('framework: 9 種を kind・sessionId 付きで順に流し、query の解決で終端する', async () => {
  const exp = defineModel(() => ({
    async query(_input, context) { const out = context.messages('s-1'); for (const k of MESSAGE_KINDS) await call(out, k, VALID[k]) },
    async abort() {},
  }))
  const got = await collect(exp({}).query({ prompt: 'x' }))
  assert.deepEqual(got.map((m) => m.kind), [...MESSAGE_KINDS])
  for (const m of got) {
    assert.deepEqual(m, { ...VALID[m.kind], kind: m.kind, sessionId: 's-1' })
    assert.equal(validateMessage(m).ok, true)
    assert.equal(Object.isFrozen(m), true)
  }
})

test('framework: 不正な message は拒否して流さない', async () => {
  const codes: string[] = []
  let tried = 0
  const exp = defineModel(() => ({
    async query(_input, context) {
      const out = context.messages('s-1')
      for (const k of MESSAGE_KINDS) {
        const bads: unknown[] = [...(INVALID[k] ?? []), { ...VALID[k], kind: k }, { ...VALID[k], sessionId: 'x' }, { ...VALID[k], extra: 1 }, null, 'text']
        for (const b of bads) { tried++; try { await call(out, k, b) } catch (e) { codes.push(codeOf(e)) } }
      }
      try { context.messages('') } catch (e) { codes.push(codeOf(e)) }
    },
    async abort() {},
  }))
  const got = await collect(exp({}).query({ prompt: 'x' }))
  assert.equal(got.length, 0)
  assert.ok(tried >= 9 * 7)
  assert.equal(codes.filter((c) => c === 'invalid_message').length, tried)
  assert.equal(codes[codes.length - 1], 'invalid_session_id')
  for (const k of MESSAGE_KINDS) assert.equal(validateMessage({ ...VALID[k], kind: k }).ok, false)
  assert.equal(validateMessage({ kind: 'other', sessionId: 's' }).ok, false)
})

test('messages: result.type は success / error / aborted だけを受け入れ、旧値 interrupted を拒否する', async () => {
  for (const type of ['success', 'error', 'aborted']) assert.equal(validateMessage({ ...VALID.result, kind: 'result', sessionId: 's-1', type }).ok, true)
  assert.equal(validateMessage({ ...VALID.result, kind: 'result', sessionId: 's-1', type: 'interrupted' }).ok, false)
  let code = ''
  const exp = defineModel(() => ({
    async query(_input, context) { try { await call(context.messages('s-1'), 'result', { ...VALID.result, type: 'interrupted' }) } catch (e) { code = codeOf(e) } },
    async abort() {},
  }))
  const got = await collect(exp({}).query({ prompt: 'x' }))
  assert.equal(got.length, 0)
  assert.equal(code, 'invalid_message')
  // tool_result.outcome の interrupted は別の値域で、変えていない
  assert.equal(validateMessage({ ...VALID.tool_result, kind: 'tool_result', sessionId: 's-1', outcome: 'interrupted' }).ok, true)
})

const echo = defineModel((options: Options) => {
  let aborted = false
  let wake: (() => void) | undefined
  let aborts = 0
  return {
    async query({ prompt }, context) {
      const out = context.messages(options.resume ?? options.sessionId ?? 's-echo')
      const inputs: AsyncIterable<PromptInput> | PromptInput[] = typeof prompt === 'string' ? [{ text: prompt }] : Array.isArray(prompt) ? [{ blocks: prompt }] : prompt
      for await (const input of inputs) {
        const text = input.blocks === undefined ? input.text : input.blocks.map((b) => (b.type === 'text' ? b.text : `[image ${b.mediaType} ${b.data.length}]`)).join('')
        aborted = false
        await out.status({ state: 'running' })
        if (text === 'wait' && !aborted) await new Promise<void>((r) => { wake = r })
        if (text === 'fail') throw new Error('boom')
        if (aborted) { await out.result({ type: 'aborted', reason: `aborts=${aborts}` }); continue }
        await out.assistant_block({ messageId: 'm', index: 0, block: 'text', text: `${options.cwd ?? ''}|${text}` })
        await out.result({ type: 'success', finalText: text })
      }
    },
    async abort() { aborts++; aborted = true; const w = wake; wake = undefined; w?.() },
  }
})

test('framework: 継続入力、abort は現在のターンだけを止め、入力を閉じると終端する', async () => {
  const input = channel<PromptInput>()
  const { query, abort } = echo({ resume: 'prev-9' })
  const it = query({ prompt: input })[Symbol.asyncIterator]()
  const next = async (): Promise<Message> => { const r = await it.next(); assert.equal(r.done, false); return r.value as Message }
  input.push({ text: 'wait' })
  assert.equal((await next()).kind, 'status')
  await abort()
  const r1 = await next()
  assert.ok(r1.kind === 'result' && r1.type === 'aborted')
  assert.equal(r1.sessionId, 'prev-9')
  input.push({ text: 'again' })
  assert.equal((await next()).kind, 'status')
  const b = await next()
  assert.ok(b.kind === 'assistant_block' && b.text === '|again')
  const r2 = await next()
  assert.ok(r2.kind === 'result' && r2.type === 'success')
  input.close()
  assert.equal((await it.next()).done, true)
  assert.equal((await it.next()).done, true)
})

test('framework: options は生成ごとに独立し、後からの変更を受けない', async () => {
  const o1: Options = { cwd: '/one' }
  const m1 = echo(o1)
  const m2 = echo({ cwd: '/two' })
  o1.cwd = '/changed'
  const [a, b] = await Promise.all([collect(m1.query({ prompt: 'p1' })), collect(m2.query({ prompt: 'p2' }))])
  assert.deepEqual(a.flatMap((m) => (m.kind === 'assistant_block' ? [m.text] : [])), ['/one|p1'])
  assert.deepEqual(b.flatMap((m) => (m.kind === 'assistant_block' ? [m.text] : [])), ['/two|p2'])
})

test('framework: plugin の失敗は、流した message の後で stream の失敗になる', async () => {
  const it = echo({}).query({ prompt: 'fail' })[Symbol.asyncIterator]()
  const first = await it.next()
  assert.ok(first.done === false && first.value.kind === 'status')
  await rejects(() => it.next(), 'plugin_failed')
  assert.equal((await it.next()).done, true)
})

test('framework: 終端の後の書き込み・実行中の二重 query・二重の読み取りを拒否する', async () => {
  let writer: MessageWriter | undefined
  let release: (() => void) | undefined
  const exp = defineModel(() => ({
    async query(_input, context) { writer = context.messages('s'); await new Promise<void>((r) => { release = r }) },
    async abort() {},
  }))
  const model = exp({})
  const stream = model.query({ prompt: 'x' })
  await rejects(() => model.query({ prompt: 'y' }), 'query_active')
  const pending = collect(stream)
  await rejects(() => stream[Symbol.asyncIterator](), 'stream_taken')
  await new Promise<void>((r) => { setTimeout(r, 5) })
  release?.()
  assert.deepEqual(await pending, [])
  await rejects(() => (writer as MessageWriter).notice({ level: 'info', code: 'c', text: 't' }), 'stream_closed')
  release = undefined
  const again = collect(model.query({ prompt: 'z' }))
  await new Promise<void>((r) => { setTimeout(r, 5) })
  ;(release as (() => void) | undefined)?.()
  assert.deepEqual(await again, [])
})

test('framework: 読み手が途中でやめたら現在のターンを止め、以後の書き込みを拒否する', async () => {
  let aborts = 0
  let late = ''
  let finished: (() => void) | undefined
  const end = new Promise<void>((r) => { finished = r })
  const exp = defineModel(() => {
    let wake: (() => void) | undefined
    return {
      async query(_input, context) {
        const out = context.messages('s')
        await out.status({ state: 'running' })
        await new Promise<void>((r) => { wake = r })
        try { await out.result({ type: 'aborted' }) } catch (e) { late = codeOf(e) }
        finished?.()
      },
      async abort() { aborts++; wake?.() },
    }
  })
  for await (const m of exp({}).query({ prompt: 'x' })) { assert.equal(m.kind, 'status'); break }
  await end
  assert.equal(aborts, 1)
  assert.equal(late, 'stream_closed')
})

test('framework: 不正な options・入力・定義を拒否する', async () => {
  await rejects(() => echo({ model: 'x' } as unknown as Options), 'invalid_options')
  await rejects(() => echo(null as unknown as Options), 'invalid_options')
  await rejects(() => echo({ canUseTool: 1 } as unknown as Options), 'invalid_options')
  await rejects(() => echo({}).query({ prompt: 1 } as unknown as { prompt: string }), 'invalid_request')
  await rejects(() => defineModel(1 as unknown as () => never), 'invalid_definition')
  await rejects(() => defineModel(() => ({}) as never)({}), 'invalid_implementation')
  await rejects(() => defineModel(() => { throw new Error('x') })({}), 'create_failed')
})

test('framework: 型付きブロック（text/image）を単発と継続入力で、中身を変えずに plugin へ渡す', async () => {
  const blocks: PromptBlock[] = [{ type: 'text', text: 'see ' }, { type: 'image', mediaType: 'image/png', data: 'AAAA' }]
  let seen: unknown
  const exp = defineModel(() => ({
    async query({ prompt }, context) {
      const out = context.messages('s')
      if (typeof prompt === 'string') throw new Error('unexpected string')
      if (Array.isArray(prompt)) { seen = prompt; await out.result({ type: 'success', finalText: 'ok' }); return }
      for await (const input of prompt) { seen = input.blocks; await out.result({ type: 'success', finalText: 'ok' }) }
    },
    async abort() { /* 止める物が無い */ },
  }))
  assert.deepEqual((await collect(exp({}).query({ prompt: blocks }))).map((m) => m.kind), ['result'])
  assert.equal(seen, blocks)
  seen = undefined
  const input = channel<PromptInput>()
  input.push({ blocks })
  input.close()
  assert.deepEqual((await collect(exp({}).query({ prompt: input }))).map((m) => m.kind), ['result'])
  assert.equal(seen, blocks)
  assert.deepEqual(blocks, [{ type: 'text', text: 'see ' }, { type: 'image', mediaType: 'image/png', data: 'AAAA' }])
  const got = await collect(echo({ cwd: '/w' }).query({ prompt: blocks }))
  assert.deepEqual(got.flatMap((m) => (m.kind === 'assistant_block' ? [m.text] : [])), ['/w|see [image image/png 4]'])
})

test('framework: 不正なブロック入力を拒否し、image を扱えない plugin は明示して失敗する', async () => {
  const bads: unknown[] = [[], [{ type: 'image', mediaType: 'image/png' }], [{ type: 'image', mediaType: '', data: 'AAAA' }], [{ type: 'audio', data: 'x' }], [{ type: 'text' }], ['x'], { blocks: [] }]
  for (const p of bads) await rejects(() => echo({}).query({ prompt: p } as unknown as { prompt: string }), 'invalid_request')
  const badInputs: unknown[] = [{}, { text: 1 }, { text: 'a', blocks: [{ type: 'text', text: 'b' }] }, { blocks: [{ type: 'image', data: 'AAAA' }] }, { blocks: [] }, null]
  for (const bad of badInputs) {
    const input = channel<PromptInput>()
    input.push(bad as PromptInput)
    await rejects(() => collect(echo({}).query({ prompt: input })), 'invalid_request')
  }
  const textOnly = defineModel(() => ({
    async query({ prompt }, context) {
      if (Array.isArray(prompt) && prompt.some((b) => b.type === 'image')) {
        throw new KurocoError('unsupported', 'image_unsupported', 'this model does not accept image input')
      }
      await context.messages('s').result({ type: 'success', finalText: 'ok' })
    },
    async abort() { /* 止める物が無い */ },
  }))
  await rejects(() => collect(textOnly({}).query({ prompt: [{ type: 'text', text: 'a' }, { type: 'image', mediaType: 'image/png', data: 'AAAA' }] })), 'image_unsupported')
  assert.deepEqual((await collect(textOnly({}).query({ prompt: [{ type: 'text', text: 'a' }] }))).map((m) => m.kind), ['result'])
})

test('framework: 読み手がやめる・plugin が終わると、継続入力の側を閉じて取り残さない', async () => {
  let returned = 0
  let n = 0
  // 1 件目だけ返し、2 件目の next() は返らない入力元
  const source: AsyncIterable<PromptInput> = {
    [Symbol.asyncIterator]: () => ({
      next: (): Promise<IteratorResult<PromptInput>> => (n++ === 0
        ? Promise.resolve({ done: false as const, value: { text: 'hi' } })
        : new Promise<IteratorResult<PromptInput>>(() => { /* 返らない */ })),
      return: async (): Promise<IteratorResult<PromptInput>> => { returned++; return { done: true as const, value: undefined } },
    }),
  }
  let ended: (() => void) | undefined
  const end = new Promise<void>((r) => { ended = r })
  let turns = 0
  const waits = defineModel(() => ({
    async query({ prompt }, context) {
      const out = context.messages('s')
      if (typeof prompt === 'string' || Array.isArray(prompt)) return
      for await (const input of prompt) { turns += input.text === 'hi' ? 1 : 0; await out.status({ state: 'running' }) }
      ended?.()
    },
    async abort() { /* 止める物が無い */ },
  }))
  for await (const m of waits({}).query({ prompt: source })) { assert.equal(m.kind, 'status'); break }
  await end
  assert.equal(turns, 1)
  assert.equal(returned, 1)

  returned = 0
  n = 0
  const once = defineModel(() => ({
    async query({ prompt }, context) {
      if (typeof prompt === 'string' || Array.isArray(prompt)) return
      const first = await prompt[Symbol.asyncIterator]().next()
      await context.messages('s').result({ type: 'success', finalText: first.done === true ? '' : first.value.text ?? '' })
    },
    async abort() { /* 止める物が無い */ },
  }))
  const got = await collect(once({}).query({ prompt: source }))
  assert.deepEqual(got.map((m) => (m.kind === 'result' && m.type === 'success' ? m.finalText : m.kind)), ['hi'])
  assert.equal(returned, 1)
})

test('framework: canUseTool は関数のまま渡り、承認・今後も許可（suggestions → updatedPermissions）・質問の答え（updatedInput.answers）・拒否を変えずに返す', async () => {
  const calls: unknown[] = []
  const rule = { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow' }
  const suggestions = [rule]
  const canUseTool: CanUseTool = async (toolName, input, request) => {
    calls.push([toolName, input, request])
    if (toolName === 'AskUserQuestion') return { behavior: 'allow', updatedInput: { ...input, answers: { q1: 'a, b' } } }
    if (toolName === 'Bash') return { behavior: 'allow', ...(request.suggestions !== undefined ? { updatedPermissions: request.suggestions } : {}) }
    return { behavior: 'deny', message: 'no' }
  }
  let got: unknown[] = []
  let mode: unknown
  let same = false
  const exp = defineModel((options) => ({
    async query(_input, context) {
      mode = options.permissionMode
      const ask = options.canUseTool
      if (ask === undefined) throw new Error('canUseTool is missing')
      same = ask === canUseTool
      got = [
        await ask('AskUserQuestion', { questions: ['q1'] }, { toolUseId: 't1' }),
        await ask('Bash', { command: 'ls' }, { toolUseId: 't2', title: 'run', suggestions }),
        await ask('Write', {}, {}),
        await ask('Bash', { command: 'pwd' }, { toolUseId: 't4' }),
      ]
      await context.messages('s').result({ type: 'success', finalText: 'ok' })
    },
    async abort() { /* 止める物が無い */ },
  }))
  await collect(exp({ canUseTool, permissionMode: 'plan' }).query({ prompt: 'x' }))
  assert.equal(same, true)
  assert.equal(mode, 'plan')
  assert.deepEqual(got, [
    { behavior: 'allow', updatedInput: { questions: ['q1'], answers: { q1: 'a, b' } } },
    { behavior: 'allow', updatedPermissions: [rule] },
    { behavior: 'deny', message: 'no' },
    { behavior: 'allow' },
  ])
  // 候補は同じ参照のまま往復する（Framework は複製も凍結もしない）。候補が無い時は updatedPermissions を付けない
  assert.equal((got[1] as { updatedPermissions?: unknown[] }).updatedPermissions === suggestions, true)
  assert.equal(suggestions[0] === rule, true)
  assert.equal(Object.isFrozen(suggestions), false)
  assert.equal('updatedPermissions' in (got[3] as object), false)
  // @ts-expect-error deny に updatedPermissions は無い（型で拒否）
  const denyWithPermissions: Awaited<ReturnType<CanUseTool>> = { behavior: 'deny', message: 'no', updatedPermissions: [] }
  void denyWithPermissions
  assert.deepEqual(calls, [
    ['AskUserQuestion', { questions: ['q1'] }, { toolUseId: 't1' }],
    ['Bash', { command: 'ls' }, { toolUseId: 't2', title: 'run', suggestions: [rule] }],
    ['Write', {}, {}],
    ['Bash', { command: 'pwd' }, { toolUseId: 't4' }],
  ])
})

test('asset manifest: 正本の例を受け入れ、不正を拒否する', () => {
  const good = {
    version: '1.0.0',
    agents: {
      'agent-a': { entry: './agent-a.mjs', models: [{ key: 'Model A', value: 'model-a' }, { key: 'Model A (alias)', value: 'model-a' }], defaultModel: 'Model A' },
      'agent-b': { entry: './agent-b.mjs', models: [{ key: 'Model B', value: 'model-b' }], defaultModel: 'Model B' },
    },
  }
  const v = validateAssetManifest(good)
  assert.ok(v.ok)
  assert.equal(v.value.agents['agent-a']?.entry, 'agent-a.mjs')
  assert.equal(v.value.agents['agent-a']?.models.length, 2)
  const a = good.agents['agent-a']
  const bads: unknown[] = [
    null, {}, { ...good, version: 'v1' }, { ...good, agents: {} }, { ...good, extra: 1 },
    { ...good, agents: { 'Agent-A': a } }, { ...good, agents: { then: a } }, { ...good, agents: { constructor: a } },
    { ...good, agents: { x: { ...a, entry: '../x.mjs' } } }, { ...good, agents: { x: { ...a, entry: '/abs/x.mjs' } } }, { ...good, agents: { x: { ...a, entry: 'x.txt' } } },
    { ...good, agents: { x: { ...a, models: [] } } }, { ...good, agents: { x: { ...a, defaultModel: 'none' } } },
    { ...good, agents: { x: { ...a, models: [{ key: 'then', value: 'v' }], defaultModel: 'then' } } },
    { ...good, agents: { x: { ...a, models: [{ key: 'K', value: 'v' }, { key: 'K', value: 'w' }], defaultModel: 'K' } } },
    { ...good, agents: { x: { ...a, models: [{ key: ' K', value: 'v' }], defaultModel: ' K' } } },
    { ...good, agents: { x: { ...a, models: [{ key: 'K', value: '' }], defaultModel: 'K' } } },
    { ...good, agents: { x: { ...a, settings: {} } } },
  ]
  for (const [i, b] of bads.entries()) assert.equal(validateAssetManifest(b).ok, false, `case ${i}`)
})

test('framework: 同じターンで重なった abort()・return() は止める処理を 1 回だけ共有し、次のターン・次の query では改めて止められる', async () => {
  let aborts = 0
  const gate = { release: (): void => { /* abort を完了させる */ }, stop: (): void => { /* ターンを終わらせる */ } }
  const tick = (): Promise<void> => new Promise<void>((r) => { setTimeout(r, 5) })
  const model = defineModel(() => ({
    async query({ prompt }, context) {
      const out = context.messages('s')
      const inputs: AsyncIterable<PromptInput> | PromptInput[] = typeof prompt === 'string' ? [{ text: prompt }] : (prompt as AsyncIterable<PromptInput>)
      for await (const input of inputs) {
        void input
        await out.status({ state: 'running', model: 'x' })
        await new Promise<void>((r) => { gate.stop = r })
        await out.result({ type: 'aborted' })
      }
    },
    async abort() {
      aborts += 1
      await new Promise<void>((r) => { gate.release = r })
      gate.stop()
    },
  }))({})
  const ch = channel<PromptInput>()
  const it = model.query({ prompt: ch })[Symbol.asyncIterator]()
  ch.push({ text: 'a' })
  assert.equal((await it.next()).value?.kind, 'status')
  // 同じターンで abort() が 2 回重なる: impl.abort は 1 回
  const a1 = model.abort()
  const a2 = model.abort()
  await tick()
  assert.equal(aborts, 1, 'overlapping abort() calls must share one abort')
  gate.release()
  await Promise.all([a1, a2])
  assert.equal((await it.next()).value?.kind, 'result')
  // 次のターン: abort() と出力の return() が重なる。改めて 1 回だけ止める
  ch.push({ text: 'b' })
  assert.equal((await it.next()).value?.kind, 'status')
  const a3 = model.abort()
  const r = it.return?.()
  await tick()
  assert.equal(aborts, 2, 'abort() and return() in one turn must share one abort')
  gate.release()
  await Promise.all([a3, r])
  await tick()
  // 次の query: 同じ instance で再開でき、改めて止められる
  const it2 = model.query({ prompt: 'c' })[Symbol.asyncIterator]()
  assert.equal((await it2.next()).value?.kind, 'status')
  const a4 = model.abort()
  await tick()
  assert.equal(aborts, 3, 'the next query must be abortable again')
  gate.release()
  await a4
  assert.equal((await it2.next()).value?.kind, 'result')
  assert.equal((await it2.next()).done, true)
})

const PUBLIC_EXPORTS = [
  'AUTH_ERRORS', 'AUTH_EXPORT_NAME', 'AUTH_INTERACTION_KINDS', 'AUTH_STATES', 'KurocoError', 'MESSAGE_KINDS', 'authError', 'defineAuth',
  'defineModel', 'validateAuthInput', 'validateAuthSchema', 'validateAuthStatus', 'validateMessage',
]
const ALL_OPTION_KEYS = [
  'resume', 'sessionId', 'systemPrompt', 'permissionMode', 'mcpServers', 'cwd', 'env', 'allowedTools', 'disallowedTools',
  'sandbox', 'outputFormat', 'maxTurns', 'canUseTool',
]

test('public: @kuroco/contract の公開入口は列挙した export だけで、内部 helper と旧 API を出さない', () => {
  assert.deepEqual(Object.keys(pub).sort(), PUBLIC_EXPORTS)
  assert.equal(pub.defineModel, defineModel)
  // @ts-expect-error 内部 helper は公開入口に無い
  assert.equal(pub.checkOptions, undefined)
  // @ts-expect-error 内部 helper は公開入口に無い
  assert.equal(pub.isModelExport, undefined)
  // @ts-expect-error 内部 helper は公開入口に無い
  assert.equal(pub.validateAssetManifest, undefined)
  // @ts-expect-error 旧 API の検査は公開入口に無い
  assert.equal(pub.validateVersionList, undefined)
})

test('framework: Options は 13 キーを宣言した型どおりの形だけで受け入れ、maxTurns は正の安全な整数だけを通す', async () => {
  const bads: unknown[] = [
    { resume: 1 }, { sessionId: 1 }, { permissionMode: 1 }, { cwd: 1 },
    { allowedTools: 'Bash' }, { allowedTools: [1] }, { disallowedTools: [null] },
    { systemPrompt: 1 }, { systemPrompt: { type: 'text', preset: 'p' } }, { systemPrompt: { type: 'preset' } },
    { systemPrompt: { type: 'preset', preset: 'p', append: 1 } },
    { mcpServers: [] }, { mcpServers: 'x' }, { env: [] }, { env: { A: 1 } },
    { maxTurns: 0 }, { maxTurns: -1 }, { maxTurns: 1.5 }, { maxTurns: '3' }, { maxTurns: Number.NaN },
    { maxTurns: Number.MAX_SAFE_INTEGER + 1 }, { model: 'x' }, { maxTokens: 1 },
  ]
  for (const b of bads) await rejects(() => echo(b as Options), 'invalid_options')
  const canUseTool: CanUseTool = async () => ({ behavior: 'deny', message: 'no' })
  const all: Options = {
    resume: 'r', sessionId: 's', systemPrompt: { type: 'preset', preset: 'p', append: 'a' }, permissionMode: 'default', mcpServers: {},
    cwd: '/x', env: { A: '1', B: undefined }, allowedTools: ['Bash'], disallowedTools: [], sandbox: {}, outputFormat: { type: 'json_schema', schema: {} }, maxTurns: 3, canUseTool,
  }
  let seen: Options | undefined
  defineModel((o) => { seen = o; return { query: async () => { /* 何も流さない */ }, abort: async () => { /* 同上 */ } } })(all)
  assert.ok(seen !== undefined)
  assert.deepEqual(Object.keys(seen).sort(), [...ALL_OPTION_KEYS].sort())
  assert.equal(seen.maxTurns, 3)
  assert.equal(seen.canUseTool, canUseTool)
  assert.equal(seen.systemPrompt === 'x', false)
  defineModel(() => ({ query: async () => { /* 同上 */ }, abort: async () => { /* 同上 */ } }))({ systemPrompt: 'plain', maxTurns: 1 })
})

test('framework: Options の permissionMode・mcpServers・sandbox・outputFormat は Claude Agent SDK 準拠の形だけを受け入れ、不正値を invalid_options で拒否する', async () => {
  // 型でも拒否される 4 件（実行時にも拒否される）
  // @ts-expect-error permissionMode は SDK の 6 値だけ
  const t1: Options = { permissionMode: 'yolo' }
  // @ts-expect-error http の MCP 設定は url が必須
  const t2: Options = { mcpServers: { s: { type: 'http' } } }
  // @ts-expect-error sandbox.enabled は boolean
  const t3: Options = { sandbox: { enabled: 'yes' } }
  // @ts-expect-error outputFormat は json_schema だけ
  const t4: Options = { outputFormat: { type: 'text', schema: {} } }
  const bads: unknown[] = [
    t1, t2, t3, t4,
    { permissionMode: '' }, { permissionMode: 'Default' },
    { mcpServers: { s: 'x' } }, { mcpServers: { s: {} } }, { mcpServers: { s: { command: 1 } } },
    { mcpServers: { s: { command: 'x', args: 'a' } } }, { mcpServers: { s: { command: 'x', env: { A: 1 } } } },
    { mcpServers: { s: { command: 'x', url: 'http://h' } } }, { mcpServers: { s: { type: 'ws', url: 'ws://h' } } },
    { mcpServers: { s: { type: 'sse' } } }, { mcpServers: { s: { type: 'sse', url: 'http://h', headers: { A: 1 } } } },
    { mcpServers: { s: { type: 'http', url: 'http://h', timeout: '1' } } },
    { mcpServers: { s: { type: 'http', url: 'http://h', tools: [{ name: 't', permission_policy: 'sometimes' }] } } },
    { mcpServers: { s: { type: 'http', url: 'http://h', tools: [{ permission_policy: 'always_ask' }] } } },
    { mcpServers: { s: { type: 'sdk', name: 'n' } } }, { mcpServers: { s: { type: 'sdk', name: 'n', instance: 'x' } } },
    { sandbox: 'on' }, { sandbox: [] }, { sandbox: { network: 'open' } }, { sandbox: { excludedCommands: 'rm' } },
    { sandbox: { ripgrep: { args: [] } } },
    { outputFormat: 'json' }, { outputFormat: {} }, { outputFormat: { type: 'json_schema' } },
    { outputFormat: { type: 'json_schema', schema: [] } }, { outputFormat: { type: 'json_schema', schema: {}, strict: true } },
  ]
  for (const b of bads) await rejects(() => echo(b as Options), 'invalid_options')
  class Server { readonly tools = new Map<string, unknown>() }
  const instance = new Server()
  const good: Options = {
    permissionMode: 'acceptEdits',
    mcpServers: {
      a: { command: 'node', args: ['s.js'], env: { A: '1' }, timeout: 5000, alwaysLoad: true },
      b: { type: 'stdio', command: 'node' },
      c: { type: 'sse', url: 'http://h/sse', headers: { A: 'b' } },
      d: { type: 'http', url: 'http://h/mcp', tools: [{ name: 't', permission_policy: 'always_ask' }] },
      e: { type: 'sdk', name: 'n', instance },
    },
    sandbox: { enabled: true, autoAllowBashIfSandboxed: false, network: { allowedDomains: ['example.com'] }, excludedCommands: ['docker'], ripgrep: { command: 'rg' }, futureKey: 1 },
    outputFormat: { type: 'json_schema', schema: { type: 'object', properties: { a: { type: 'string' } } } },
  }
  const got: Options[] = []
  const exp = defineModel((o) => { got.push(o); return { query: async () => { /* 何も流さない */ }, abort: async () => { /* 同上 */ } } })
  exp(good)
  const seen = got[0]
  assert.ok(seen !== undefined)
  // 最上位は prototype の無い object で渡る（中身は同じ）
  assert.equal(Object.getPrototypeOf(seen), null)
  assert.deepEqual(plain(seen), good)
  // class の instance（SDK の MCP server）は複製せず参照のまま渡る
  assert.equal((seen.mcpServers?.['e'] as { instance?: unknown }).instance, instance)
  for (const permissionMode of ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'] as const) exp({ permissionMode })
  assert.equal(got.length, 7)
})

test('framework: sandbox の入れ子（network・filesystem・credentials）は SDK に実在する field の型だけを検査し、未知の key と ZodCatch の field は拒否しない', async () => {
  // 型でも拒否される 3 件（実行時にも拒否される）
  // @ts-expect-error network.allowLocalPorts は number の配列
  const t1: Options = { sandbox: { network: { allowLocalPorts: ['80'] } } }
  // @ts-expect-error filesystem.deny の access は write だけ
  const t2: Options = { sandbox: { filesystem: { deny: [{ path: '/x', access: 'read' }] } } }
  // @ts-expect-error credentials.preset は none か standard
  const t3: Options = { sandbox: { credentials: { preset: 'all' } } }
  const bads: unknown[] = [
    t1, t2, t3,
    { sandbox: { network: { allowedDomains: 'example.com' } } }, { sandbox: { network: { allowLocalBinding: 1 } } },
    { sandbox: { network: { httpProxyPort: '8080' } } }, { sandbox: { network: { allow: 'example.com' } } },
    { sandbox: { network: { tlsTerminate: { excludeDomains: [1] } } } }, { sandbox: { network: { tlsTerminate: 'on' } } },
    { sandbox: { filesystem: { allowWrite: '/x' } } }, { sandbox: { filesystem: { disabled: 'no' } } },
    { sandbox: { filesystem: { allow: [1] } } }, { sandbox: { filesystem: { allow: [{}] } } },
    { sandbox: { filesystem: { allow: [{ path: '/x', extra: 1 }] } } }, { sandbox: { filesystem: { ask: [{ path: '/x', yesLasts: 'request' }] } } },
    { sandbox: { credentials: { files: {} } } }, { sandbox: { credentials: { allowPlaintextInject: 'yes' } } },
    { sandbox: { credentials: { awsPairs: [{ accessKeyIdVar: 'A' }] } } }, { sandbox: { credentials: { sigv4: { streaming: 'allow' } } } },
    { sandbox: { ignoreViolations: { git: '/x' } } }, { sandbox: { enableWeakerNestedSandbox: 1 } }, { sandbox: { allowNestedUserNamespaces: 'x' } },
  ]
  for (const b of bads) await rejects(() => echo(b as Options), 'invalid_options')
  const got: Options[] = []
  const exp = defineModel((o) => { got.push(o); return { query: async () => { /* 何も流さない */ }, abort: async () => { /* 同上 */ } } })
  const last = (): Options => { const o = got[got.length - 1]; assert.ok(o !== undefined); return o }
  // 型どおりの正例
  const typed: Options = {
    sandbox: {
      network: {
        covers: 'commands', allowedDomains: ['example.com'], allow: ['example.com', { domain: ['a.test'], access: 'read' }], deny: [{ domain: 'b.test', unless: ['c.test'] }],
        allowLocalPorts: [8080], httpProxyPort: 3128, tlsTerminate: { excludeDomains: ['x.test'], onlyWhereNeeded: true },
      },
      filesystem: { allowWrite: ['/tmp'], allow: ['/a', { path: ['/b'] }], deny: [{ path: '/c', access: 'write' }], ask: [{ path: '/d', reason: 'r', yesLasts: 'session' }], disabled: false },
      credentials: {
        preset: 'standard', files: [{ path: '/k', mode: 'mask' }], envVars: [{ name: 'T', mode: 'deny' }],
        awsPairs: [{ accessKeyIdVar: 'A', secretAccessKeyVar: 'S' }], sigv4: { streaming: 'deny' },
      },
      ignoreViolations: { git: ['/x'] }, enableWeakerNestedSandbox: false, allowNestedUserNamespaces: true, limits: 'network',
    },
  }
  exp(typed)
  assert.deepEqual(plain(last().sandbox), typed.sandbox)
  // SDK が拒否しない物は Kuroco も拒否しない: $strip / $loose の未知の key、ZodCatch の field の不正値
  const loose = {
    sandbox: {
      network: { covers: 'bogus', futureKey: 1, tlsTerminate: { futureKey: 1 } }, filesystem: { futureKey: [] }, credentials: { sigv4: { futureKey: 1 } },
      limits: 'bogus', bwrapPath: 1, socatPath: 1, futureKey: 1,
    },
  }
  exp(loose as unknown as Options)
  assert.deepEqual(plain(last().sandbox), loose.sandbox)
  assert.equal(got.length, 2)
})

test('framework: options の最上位は素の object だけ。継承した値は読まず、自身の列挙可能な key だけを検査して渡す', async () => {
  class Opts { cwd = '/x' }
  const bads: unknown[] = [Object.create({ maxTurns: 3 }), Object.create({ model: 'x' }), new Opts(), new Map(), new Date(), [], 'x', 1, null, () => ({})]
  for (const b of bads) await rejects(() => echo(b as Options), 'invalid_options')
  const got: Options[] = []
  const exp = defineModel((o) => { got.push(o); return { query: async () => { /* 何も流さない */ }, abort: async () => { /* 同上 */ } } })
  const last = (): Options => { const o = got[got.length - 1]; assert.ok(o !== undefined); return o }
  // prototype の無い object は素の object として受け入れる
  exp(Object.assign(Object.create(null) as Record<string, unknown>, { cwd: '/x', maxTurns: 2 }) as Options)
  assert.deepEqual({ ...last() }, { cwd: '/x', maxTurns: 2 })
  // Object.prototype に不正な値が在っても、自身の key でなければ検査にも結果にも現れない
  Object.defineProperty(Object.prototype, 'maxTurns', { value: -1, configurable: true, enumerable: false, writable: true })
  try {
    exp({ cwd: '/y' })
    assert.deepEqual(Object.keys(last()), ['cwd'])
    assert.equal(Object.prototype.hasOwnProperty.call(last(), 'maxTurns'), false)
    // plugin が受け取った値から読んでも、Object.prototype 上の値は現れない
    assert.equal(last().maxTurns, undefined)
    assert.equal('maxTurns' in last(), false)
    // 入れ子の素の object も prototype 無しで渡る（sandbox・mcpServers・env・outputFormat.schema から Object.prototype 上の値は読めない）
    exp({ sandbox: { network: {} }, mcpServers: { a: { command: 'x' } }, env: { A: '1' }, outputFormat: { type: 'json_schema', schema: {} } })
    const o = last() as unknown as Record<string, unknown>
    const at = (v: unknown, k: string): unknown => (v as Record<string, unknown>)[k]
    for (const n of [o.sandbox, at(o.sandbox, 'network'), o.mcpServers, at(o.mcpServers, 'a'), o.env, at(o.outputFormat, 'schema')]) {
      assert.ok(typeof n === 'object' && n !== null)
      assert.equal(Object.getPrototypeOf(n), null)
      assert.equal(at(n, 'maxTurns'), undefined)
    }
  } finally {
    delete (Object.prototype as { maxTurns?: unknown }).maxTurns
  }
  assert.equal(got.length, 3)
})

test('asset manifest: models の contextWindow は省略可で、正の安全な整数だけを受け入れる', () => {
  const make = (model: Record<string, unknown>): unknown => ({ version: '1.0.0', agents: { 'agent-a': { entry: './agent-a.mjs', models: [model], defaultModel: 'Model A' } } })
  const withCw = validateAssetManifest(make({ key: 'Model A', value: 'model-a', contextWindow: 200000 }))
  assert.ok(withCw.ok)
  assert.equal(withCw.value.agents['agent-a']?.models[0]?.contextWindow, 200000)
  const without = validateAssetManifest(make({ key: 'Model A', value: 'model-a' }))
  assert.ok(without.ok)
  assert.equal('contextWindow' in (without.value.agents['agent-a']?.models[0] ?? {}), false)
  for (const cw of [0, -1, 1.5, '200000', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(validateAssetManifest(make({ key: 'Model A', value: 'model-a', contextWindow: cw })).ok, false, `contextWindow ${String(cw)}`)
  }
})

const failed = await runAll()
process.exit(typeof failed === 'number' && failed > 0 ? 1 : 0)
