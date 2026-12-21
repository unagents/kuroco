export const RUN_STATES = ['starting', 'running', 'terminal', 'closed'] as const
export type RunState = (typeof RUN_STATES)[number]

const NEXT: Record<RunState, readonly RunState[]> = {
  starting: ['running', 'terminal'], // 開始失敗は starting から直接終端
  running: ['terminal'],
  terminal: ['closed'],
  closed: [],
}

export function canTransition(from: RunState, to: RunState): boolean {
  return NEXT[from].includes(to)
}
