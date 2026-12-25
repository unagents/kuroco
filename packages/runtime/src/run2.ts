import {
  KurocoError, checkCapability, checkQuestionRequest, readQuestionRequestId, resolveQuestionReply, validateApprovalRequestV2, validateEventV2,
  type AnswerResult, type ApprovalDecision, type ApprovalRequestV2, type ApprovalResolution, type ContractViolationCodeV2, type Failure,
  type HostRunHandleV2, type Interaction, type ModeCapabilityV2, type PluginRunHandleV2, type Question, type QuestionRejectCode,
  type RunEventV2, type TerminalEvent, type TerminalStatus,
} from '@kuroco/contract/dist/src/internal.js'
import { isObj } from './config.js'
import { errText } from './fetch.js'

export interface RunV2Options {
  requestId: string
  mode: ModeCapabilityV2
  /** 起動前に照合した、ホストが応答できる対話。 */
  interaction: Interaction
  /** ホストの承認窓口。 */
  approve?: (req: ApprovalRequestV2, signal: AbortSignal) => Promise<ApprovalDecision>
  log: (level: 'warn', message: string) => void
  onRelease: () => void
}

/** 契約 v2 の run 1 件の制御。プラグインの `start` を呼ぶ前に作り、ハンドルを得た後に `attach` する。 */
export interface RunV2Core {
  /** プラグインへ渡す承認窓口（runtime が包んだ物）。 */
  requestApproval(req: unknown, signal?: AbortSignal): Promise<ApprovalDecision>
  attach(inner: PluginRunHandleV2, signal?: AbortSignal): HostRunHandleV2
  /** 開始に失敗・中断した時に、保留中の要求を閉じて以後何も渡さない。冪等。 */
  abandon(): void
}

type Body<E = RunEventV2> = E extends unknown ? Omit<E, 'requestId' | 'seq'> : never
/** 要求が pending でなくなった理由。`end`（ターン終了・終端・close）では `running` を出さない。 */
type Why = 'response' | 'withdrawn' | 'interrupt' | 'end'
type QuestionState = 'pending' | 'delivering' | 'responded' | 'closed'
interface ApprovalEntry { pending: boolean; settle: (resolution: ApprovalResolution, why: Why) => void }
interface QuestionEntry { questions: Question[]; state: QuestionState }

const stateOf = (q: QuestionEntry): QuestionState => q.state
const DENIED: ApprovalDecision = Object.freeze({ approved: false })

/**
 * 契約 v2 の実行制御（仕様 §6）。
 * - プラグインのイベントを v2 のスキーマ・プラグイン側の seq・能力・相関で検査し、ホスト向けに seq を振り直す
 * - 承認窓口を包んで要求の状態を持ち、`approval.*`・`*.resolved`・`waiting_input`・pending が 0 件へ戻った時の `running` を出す
 * - 契約違反は、pending の要求を expired で閉じてから failed で終端する。違反したイベントは渡さない
 * - 終端はちょうど 1 回。終端の後は何も渡さない
 */
export function createRunV2(o: RunV2Options): RunV2Core {
  const requestId = o.requestId
  const canApprove = o.mode.approval !== 'none' && o.interaction.approval
  const canAsk = o.mode.question !== 'none' && o.interaction.question
  const queue: RunEventV2[] = []
  let hostSeq = 0
  let pluginSeq = 0
  /** 終端をホスト向けの列へ入れた（または放棄した）。以後は何も足さない。 */
  let ended = false
  let inner: PluginRunHandleV2 | undefined
  let outerSignal: AbortSignal | undefined
  let iterator: AsyncIterator<unknown> | undefined
  let reading = false
  let notify: (() => void) | undefined
  let released: Promise<void> | undefined
  let interruptP: Promise<void> | undefined
  let closeP: Promise<void> | undefined
  let pendingCount = 0
  const approvals = new Map<string, ApprovalEntry>()
  const questions = new Map<string, QuestionEntry>()
  const finalized = new Set<string>()
  /** callId → tool.finished が出たか。 */
  const calls = new Map<string, boolean>()
  /** taskId → ended が出たか。 */
  const tasks = new Map<string, boolean>()

  const wake = (): void => { const n = notify; notify = undefined; n?.() }
  const emit = (body: Body): void => {
    if (ended) return
    queue.push({ ...body, requestId, seq: hostSeq++ } as RunEventV2)
    wake()
  }
  const addPending = (): void => { if (pendingCount++ === 0) emit({ type: 'state', state: 'waiting_input' }) }
  const removePending = (why: Why): void => { if (--pendingCount === 0 && why !== 'end') emit({ type: 'state', state: 'running' }) }

  function onAbort(): void { void interrupt() }

  const release = (): Promise<void> => (released ??= (async () => {
    outerSignal?.removeEventListener('abort', onAbort)
    o.onRelease()
    const h = inner
    if (!h) return
    try { void Promise.resolve(iterator?.return?.()).catch(() => {}) } catch { /* 解放は試みるだけ */ }
    try { await h.close() } catch (e) { o.log('warn', `plugin close failed: ${errText(e)}`) }
  })())

  /** pending の要求をすべて expired で閉じる。 */
  function expireAll(why: 'interrupt' | 'end'): void {
    for (const a of [...approvals.values()]) a.settle('expired', why)
    for (const [id, q] of questions) {
      if (q.state !== 'pending' && q.state !== 'delivering') continue
      q.state = 'closed'
      emit({ type: 'question.resolved', questionRequestId: id, resolution: 'expired' })
      removePending(why)
    }
  }

  function finish(status: TerminalStatus, failure?: Failure): void {
    if (ended) return
    expireAll('end')
    const t: TerminalEvent = { requestId, seq: hostSeq++, type: 'terminal', status }
    if (failure) t.failure = { category: failure.category, code: failure.code, message: failure.message }
    queue.push(t)
    ended = true
    wake()
    void release()
  }
  const violation = (code: ContractViolationCodeV2, message: string): void => { finish('failed', { category: 'contract', code, message }) }
  const correlation = (message: string): void => { violation('event_correlation_invalid', message) }

  async function requestApproval(raw: unknown, s?: AbortSignal): Promise<ApprovalDecision> {
    if (ended) return DENIED
    if (!canApprove) { violation('interaction_violation', 'plugin called the approval window although approval is unavailable for this run'); return DENIED }
    const v = validateApprovalRequestV2(raw)
    if (!v.ok) {
      finish('failed', { category: 'contract', code: 'invalid_event', message: v.issues.map((i) => `${i.path}:${i.code}`).join(', ') })
      return DENIED
    }
    const r = v.value
    if (approvals.has(r.approvalId)) { violation('request_id_reused', `approvalId is already used: ${r.approvalId}`); return DENIED }
    const ac = new AbortController()
    return await new Promise<ApprovalDecision>((resolve) => {
      const withdraw = (): void => { entry.settle('withdrawn', 'withdrawn') }
      const entry: ApprovalEntry = {
        pending: true,
        settle: (resolution, why) => {
          if (!entry.pending) return
          entry.pending = false
          s?.removeEventListener('abort', withdraw)
          // 取り下げ・失効した要求は、ホストの窓口へ渡した signal を abort する。その後の返答は捨てる
          if (resolution === 'withdrawn' || resolution === 'expired') ac.abort()
          emit({ type: 'approval.resolved', approvalId: r.approvalId, resolution })
          removePending(why)
          resolve({ approved: resolution === 'approved' })
        },
      }
      approvals.set(r.approvalId, entry)
      const operation = { ...r.operation, input: structuredClone(r.operation.input) }
      emit({ type: 'approval.requested', approvalId: r.approvalId, kind: r.kind, summary: r.summary, operation })
      addPending()
      if (s?.aborted) { withdraw(); return }
      s?.addEventListener('abort', withdraw, { once: true })
      const approve = o.approve
      if (!approve) { entry.settle('denied', 'response'); return }
      // 窓口へは複製を渡す。ホストが書き換えても、プラグインの依頼と発行済みのイベントは変わらない
      Promise.resolve().then(() => approve(structuredClone(r), ac.signal)).then(
        (d) => { entry.settle(isObj(d) && d['approved'] === true ? 'approved' : 'denied', 'response') },
        (e) => {
          if (entry.pending) o.log('warn', `approval window failed, treated as denied: ${errText(e)}`)
          entry.settle('denied', 'response')
        },
      )
    })
  }

  function onEvent(raw: unknown): void {
    const v = validateEventV2(raw)
    if (!v.ok) { finish('failed', { category: 'contract', code: 'invalid_event', message: v.issues.map((i) => `${i.path}:${i.code}`).join(', ') }); return }
    const e = v.value
    if (e.requestId !== requestId) { finish('failed', { category: 'contract', code: 'request_id_mismatch', message: 'event requestId differs from the run' }); return }
    if (e.seq !== pluginSeq) { finish('failed', { category: 'contract', code: 'seq_gap', message: `event seq ${e.seq}, expected ${pluginSeq}` }); return }
    pluginSeq++
    if (e.type === 'terminal') { finish(e.status, e.failure); return }
    if (e.type === 'approval.requested' || e.type === 'approval.resolved'
      || (e.type === 'question.resolved' && e.resolution !== 'withdrawn')
      || (e.type === 'state' && e.state === 'waiting_input')) {
      violation('plugin_event_forbidden', `plugin must not emit ${e.type}${e.type === 'state' ? ' waiting_input' : e.type === 'question.resolved' ? ` ${e.resolution}` : ''}`)
      return
    }
    const cap = checkCapability(e, o.mode.output)
    if (cap !== undefined) { violation('capability_violation', cap); return }
    if ('parentCallId' in e && e.parentCallId !== undefined && !calls.has(e.parentCallId)) { correlation(`parentCallId refers to an unknown callId: ${e.parentCallId}`); return }

    switch (e.type) {
      case 'message.delta':
        if (finalized.has(JSON.stringify([e.messageId, e.blockIndex]))) { correlation('message.delta after the block was finalized'); return }
        break
      case 'message.block': {
        const key = JSON.stringify([e.messageId, e.blockIndex])
        if (finalized.has(key)) { correlation('duplicate message.block for the same messageId and blockIndex'); return }
        finalized.add(key)
        break
      }
      case 'tool.called':
        if (calls.has(e.callId)) { correlation(`callId is already used: ${e.callId}`); return }
        calls.set(e.callId, false)
        break
      case 'tool.finished':
        if (calls.get(e.callId) !== false) { correlation(`tool.finished without a matching tool.called, or a second one: ${e.callId}`); return }
        calls.set(e.callId, true)
        break
      case 'task':
        if (e.phase === 'started') {
          if (tasks.has(e.taskId)) { correlation(`task is already started: ${e.taskId}`); return }
          tasks.set(e.taskId, false)
        } else {
          if (tasks.get(e.taskId) !== false) { correlation(`task ${e.phase} before started or after ended: ${e.taskId}`); return }
          if (e.phase === 'ended') tasks.set(e.taskId, true)
        }
        break
      case 'state':
        // pending が 1 件以上の間は、runtime の waiting_input を保つ
        if (e.state === 'running' && pendingCount > 0) return
        break
      case 'turn.ended':
        expireAll('end')
        break
      case 'question.requested': {
        if (!canAsk) { violation('interaction_violation', 'plugin emitted question.requested although questions are unavailable for this run'); return }
        if (questions.has(e.questionRequestId)) { violation('request_id_reused', `questionRequestId is already used: ${e.questionRequestId}`); return }
        const bad = checkQuestionRequest(e.questions)
        if (bad !== undefined) { violation('question_request_invalid', bad); return }
        questions.set(e.questionRequestId, { questions: structuredClone(e.questions), state: 'pending' })
        queue.push({ ...e, seq: hostSeq++ })
        wake()
        addPending()
        return
      }
      case 'question.resolved': {
        const q = questions.get(e.questionRequestId)
        if (!q || q.state !== 'pending') { correlation(`question.resolved withdrawn for a request that is not pending: ${e.questionRequestId}`); return }
        q.state = 'closed'
        queue.push({ ...e, seq: hostSeq++ })
        wake()
        removePending('withdrawn')
        return
      }
      default:
        break
    }
    queue.push({ ...e, seq: hostSeq++ })
    wake()
  }

  async function readOne(h: PluginRunHandleV2): Promise<void> {
    try {
      if (!iterator) {
        try { iterator = (h.events as AsyncIterable<unknown>)[Symbol.asyncIterator]() } catch (e) {
          finish('failed', { category: 'run', code: 'plugin_threw', message: errText(e) }); return
        }
      }
      let r: IteratorResult<unknown>
      try { r = await iterator.next() } catch (e) {
        finish('failed', { category: 'run', code: 'plugin_threw', message: errText(e) }); return
      }
      if (ended) return
      if (typeof r !== 'object' || r === null) { finish('failed', { category: 'contract', code: 'invalid_event', message: 'iterator returned a non-object' }); return }
      if (r.done) { finish('failed', { category: 'run', code: 'missing_terminal', message: 'events ended without a terminal event' }); return }
      onEvent(r.value)
    } finally {
      reading = false
      wake()
    }
  }

  async function* pump(): AsyncGenerator<RunEventV2, void, undefined> {
    try {
      for (;;) {
        const e = queue.shift()
        if (e) {
          yield e
          if (e.type === 'terminal') return
          continue
        }
        if (ended) return
        const w = new Promise<void>((r) => { notify = r })
        if (!reading && inner) { reading = true; void readOne(inner) }
        await w
      }
    } finally {
      // ホストが読むのを途中でやめた時も、保留中の要求を閉じて解放する
      finish('cancelled')
    }
  }

  function interrupt(): Promise<void> {
    if (!interruptP) {
      const p = (async (): Promise<void> => {
        if (ended) return
        expireAll('interrupt')
        const h = inner
        if (!h) return
        try { await h.interrupt() } catch (e) { o.log('warn', `plugin interrupt failed: ${errText(e)}`) }
      })()
      interruptP = p
      void p.finally(() => { if (interruptP === p) interruptP = undefined })
    }
    return interruptP
  }

  async function answerQuestion(reply: unknown): Promise<AnswerResult> {
    const no = (code: QuestionRejectCode, message: string): AnswerResult => ({ accepted: false, code, message })
    if (!canAsk) return no('question_unsupported', 'this run does not handle questions')
    const id = readQuestionRequestId(reply)
    const q = id === undefined ? undefined : questions.get(id)
    if (id === undefined || !q) return no('question_unknown', 'questionRequestId does not belong to this run')
    if (q.state === 'responded' || q.state === 'delivering') return no('question_already_resolved', `question request is already resolved: ${id}`)
    if (q.state === 'closed') return no('question_expired', `question request was closed without an answer: ${id}`)
    const r = resolveQuestionReply(q.questions, reply)
    if (!r.ok) return no('question_invalid_answer', r.message)
    q.state = 'delivering'
    try {
      const h = inner
      if (!h || typeof h.answerQuestion !== 'function') throw new Error('plugin does not implement answerQuestion')
      await h.answerQuestion(r.reply)
    } catch (e) {
      // v1 の途中例外と同じく run を失敗で終端する。要求は expired で閉じる
      finish('failed', { category: 'run', code: 'answer_question_failed', message: errText(e) })
      q.state = 'closed'
      return no('question_delivery_failed', errText(e))
    }
    // 受け渡しの間に、ターン終了・終端・close・中断で閉じた
    if (stateOf(q) !== 'delivering') return no('question_expired', `question request was closed before the answer was delivered: ${id}`)
    q.state = 'responded'
    emit({ type: 'question.resolved', questionRequestId: id, resolution: r.reply.outcome })
    removePending('response')
    return { accepted: true }
  }

  function attach(h: PluginRunHandleV2, signal?: AbortSignal): HostRunHandleV2 {
    inner = h
    if (ended) {
      // 開始中に終端が決まっていた（開始中の契約違反）。解放は済んでいるので、ここで得たハンドルを閉じる
      void Promise.resolve().then(() => h.close()).catch((e: unknown) => { o.log('warn', `plugin close failed: ${errText(e)}`) })
    }
    const gen = pump()
    const handle: HostRunHandleV2 = {
      contractVersion: 2,
      events: { [Symbol.asyncIterator]: () => gen },
      interrupt,
      close: () => (closeP ??= (async () => {
        finish('cancelled')
        await release()
      })()),
      answerQuestion: (reply) => answerQuestion(reply),
    }
    if (o.mode.send && typeof h.send === 'function') {
      const send = h.send.bind(h)
      handle.send = async (message: unknown): Promise<void> => {
        if (ended) throw new KurocoError('unsupported', 'not_running', 'run is not running')
        try { await send(message) } catch (e) { throw new KurocoError('run', 'send_failed', errText(e), { cause: e }) }
      }
    }
    if (signal && !ended) {
      outerSignal = signal
      if (signal.aborted) void interrupt()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    return handle
  }

  function abandon(): void {
    if (ended) return
    expireAll('end')
    ended = true
    queue.length = 0
    wake()
  }

  return { requestApproval, attach, abandon }
}
