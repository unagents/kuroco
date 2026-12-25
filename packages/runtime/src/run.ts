import {
  KurocoError, canTransition, validateEvent,
  type Failure, type RunEvent, type RunHandle, type RunState, type TerminalEvent, type TerminalStatus,
} from '@kuroco/contract/dist/src/internal.js'
import { errText } from './fetch.js'

export interface RunOptions {
  requestId: string
  /** プラグインの run ハンドル。開始前に終端が決まった時は渡さない。 */
  inner?: RunHandle
  /** 開始前に決まった終端（開始失敗・開始前の中断）。 */
  pre?: { status: TerminalStatus; failure?: Failure }
  /** manifest のモードが send を受け付けるか。 */
  allowSend: boolean
  signal?: AbortSignal
  log: (level: 'warn', message: string) => void
  onRelease: () => void
  /** interrupt の要求時に呼ぶ（保留中の承認要求の取り消し）。 */
  onInterrupt?: () => void
}

const CLOSED = Symbol('closed')

/**
 * 共通の実行制御。状態は starting → running → terminal → closed。
 * - プラグインのイベントを実行時に検証し、requestId と seq（0 起点の連番）を確かめる
 * - 終端はちょうど1回だけホストへ渡し、以後は読まない（重複終端・終端後イベントを渡さない）
 * - 読み取りが終端なしで終わった／途中で例外になった時は共通の失敗で終端する
 * - interrupt と close は冪等。close は待機中の読み取りも解放する
 * - interrupt の後でも、cancelled になるのはプラグインが cancelled 終端を出した時だけ。
 *   途中例外・終端なしの終了は、interrupt の後でも共通の失敗にする（仕様 §4）
 */
export function createRun(o: RunOptions): RunHandle {
  let state: RunState = 'starting'
  const to = (next: RunState): void => { if (canTransition(state, next)) state = next }
  const inner = o.inner
  let iterator: AsyncIterator<unknown> | undefined
  let seq = 0
  let closeRequested = false
  let interruptP: Promise<void> | undefined
  let closeP: Promise<void> | undefined
  let released: Promise<void> | undefined
  let wakeClosed: () => void = () => {}
  const closedSignal = new Promise<typeof CLOSED>((r) => { wakeClosed = () => r(CLOSED) })

  function onAbort(): void { void handle.interrupt() }

  const release = (): Promise<void> => (released ??= (async () => {
    o.signal?.removeEventListener('abort', onAbort)
    o.onRelease()
    if (!inner) return
    try { void Promise.resolve(iterator?.return?.()).catch(() => {}) } catch { /* 解放は試みるだけ */ }
    try { await inner.close() } catch (e) { o.log('warn', `plugin close failed: ${errText(e)}`) }
  })())

  const terminal = (status: TerminalStatus, failure?: Failure): TerminalEvent => {
    to('terminal')
    void release()
    const e: TerminalEvent = { requestId: o.requestId, seq: seq++, type: 'terminal', status }
    if (failure) e.failure = { category: failure.category, code: failure.code, message: failure.message }
    return e
  }
  const failed = (category: Failure['category'], code: string, message: string): TerminalEvent =>
    terminal('failed', { category, code, message })

  async function* pump(): AsyncGenerator<RunEvent, void, undefined> {
    try {
      if (o.pre) { yield terminal(o.pre.status, o.pre.failure); return }
      if (!inner) return
      if (closeRequested) { yield terminal('cancelled'); return }
      try { iterator = (inner.events as AsyncIterable<unknown>)[Symbol.asyncIterator]() } catch (e) {
        yield failed('run', 'plugin_threw', errText(e)); return
      }
      for (;;) {
        // close 済みなら読まない（close がプラグインの読み取りを先に終わらせた後の「終端なし」を失敗にしない）
        if (closeRequested) { yield terminal('cancelled'); return }
        let r: IteratorResult<unknown> | typeof CLOSED
        try { r = await Promise.race([closedSignal, iterator.next()]) } catch (e) {
          yield failed('run', 'plugin_threw', errText(e)); return
        }
        if (r === CLOSED) { yield terminal('cancelled'); return }
        if (typeof r !== 'object' || r === null) { yield failed('contract', 'invalid_event', 'iterator returned a non-object'); return }
        if (r.done) {
          yield failed('run', 'missing_terminal', 'events ended without a terminal event'); return
        }
        const v = validateEvent(r.value)
        if (!v.ok) { yield failed('contract', 'invalid_event', v.issues.map((i) => `${i.path}:${i.code}`).join(', ')); return }
        const e = v.value
        if (e.requestId !== o.requestId) { yield failed('contract', 'request_id_mismatch', 'event requestId differs from the run'); return }
        if (e.seq !== seq) { yield failed('contract', 'seq_gap', `event seq ${e.seq}, expected ${seq}`); return }
        if (e.type === 'terminal') { yield terminal(e.status, e.failure); return }
        seq++
        yield e
      }
    } finally {
      to('terminal')
      void release()
    }
  }

  const gen = pump()
  const handle: RunHandle = {
    events: { [Symbol.asyncIterator]: () => gen },
    interrupt: () => (interruptP ??= (async () => {
      if (state === 'terminal' || state === 'closed') return
      try { o.onInterrupt?.() } catch { /* 取り消しは試みるだけ */ }
      if (!inner) return
      try { await inner.interrupt() } catch (e) { o.log('warn', `plugin interrupt failed: ${errText(e)}`) }
    })()),
    close: () => (closeP ??= (async () => {
      closeRequested = true
      wakeClosed()
      await release()
      to('terminal')
      to('closed')
    })()),
  }
  if (o.allowSend && inner && typeof inner.send === 'function') {
    const send = inner.send.bind(inner)
    handle.send = async (message: unknown): Promise<void> => {
      if (state !== 'running') throw new KurocoError('unsupported', 'not_running', 'run is not running')
      try { await send(message) } catch (e) { throw new KurocoError('run', 'send_failed', errText(e), { cause: e }) }
    }
  }
  if (inner) to('running')
  if (o.signal && inner) {
    if (o.signal.aborted) void handle.interrupt()
    else o.signal.addEventListener('abort', onAbort, { once: true })
  }
  return handle
}
