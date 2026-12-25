// 作者用 Framework の公開入口。ここに列挙した物だけが @kuroco/contract の公開 I/F。
// 検査の内部 helper と旧 API（host / v2 / plugin）の型は internal.ts にあり、この入口からは公開しない。
export { defineModel } from './framework.js'
export type {
  CanUseTool, MessageWriter, Model, ModelExport, Options, Payload, PermissionResult, PluginImplementation,
  Prompt, PromptBlock, PromptInput, QueryContext,
} from './framework.js'
export { MESSAGE_KINDS, validateMessage } from './messages.js'
export type {
  AssistantBlockBody, AttachmentRef, ClientRef, ContextBody, Message, MessageKind, NoticeBody, ResultBody, RunErrorCode, RunUsage,
  StatusBody, TaskBody, ToolCallBody, ToolResultBody, UserMessageBody,
} from './messages.js'
export { KurocoError } from './errors.js'
export type { Failure, FailureCategory } from './errors.js'
