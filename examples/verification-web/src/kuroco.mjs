/**
 * createKuroco の合意済み外形（検証用の接合）。薄い共通ラッパーで、エージェント別の分岐を持たない。
 *   const { query, abort } = createKuroco({ model, resume, sessionId, systemPrompt, permissionMode, mcpServers, cwd, env,
 *                                           allowedTools, disallowedTools, sandbox, outputFormat, canUseTool })
 *   for await (const message of query({ prompt })) { ... }
 * 継続入力は開いたままの入力ストリーム（prompt に AsyncIterable を渡す）、中断は abort()、終了は入出力ストリームを閉じる。
 * model は LoadAgent が返したモデルインスタンス。options はそのままモデルの query へ渡す。
 */
export function createKuroco({ model, ...options }) {
  if (typeof model?.query !== 'function') throw new TypeError('createKuroco: model は LoadAgent が返したモデルインスタンス')
  let current = null
  return {
    query({ prompt }) {
      const q = model.query({ prompt, options })
      current = q
      return q
    },
    /** 現在の query を中断する。中断後も同じインスタンスから次の query を実行できる。 */
    async abort() {
      await current?.interrupt()
    },
  }
}

/** 継続入力用の、開いたままにできる入力ストリーム。close() で入力側を閉じる。 */
export function openInput() {
  const items = []
  const waiters = []
  let closed = false
  return {
    push(v) {
      if (closed) return false
      const w = waiters.shift()
      if (w) w({ value: v, done: false }); else items.push(v)
      return true
    },
    close() {
      if (closed) return
      closed = true
      for (const w of waiters.splice(0)) w({ value: undefined, done: true })
    },
    get closed() { return closed },
    [Symbol.asyncIterator]() {
      return {
        next: () => items.length ? Promise.resolve({ value: items.shift(), done: false })
          : closed ? Promise.resolve({ value: undefined, done: true })
          : new Promise((r) => waiters.push(r)),
        return: async () => ({ value: undefined, done: true }),
      }
    },
  }
}
