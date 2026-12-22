import type { RunHandle } from './plugin.js'
import type { AnswerResult, QuestionReply, RunEventV2 } from './v2.js'

/**
 * ホストが受け取る実行ハンドル（仕様 §6.7）。その run のイベントの契約版 `contractVersion` を持つ。
 * runtime は版を下げる変換も上げる変換もしない。
 */
export interface HostRunHandleV1 extends RunHandle {
  contractVersion: 1
  /** v1 の run は質問を扱わない。常に `question_unsupported` を返す。 */
  answerQuestion(reply: QuestionReply): Promise<AnswerResult>
}

export interface HostRunHandleV2 {
  contractVersion: 2
  events: AsyncIterable<RunEventV2>
  /** 対応するモードのみ。 */
  send?(message: unknown): Promise<void>
  interrupt(): Promise<void>
  /** 冪等。 */
  close(): Promise<void>
  /** 拒否は run を失敗させない（仕様 §6.4）。 */
  answerQuestion(reply: QuestionReply): Promise<AnswerResult>
}

export type HostRunHandle = HostRunHandleV1 | HostRunHandleV2
