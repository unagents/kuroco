# 共通 message 9 種の照合表

正本: `docs/agreed/agent-message-formats.md`（bantou a350847bd94e545672ade045641eb94c7a46c374 の `packages/agent-bridge/docs/agent-message-formats.md` を原文のまま複製）。
照合対象: `packages/contract/src/messages.ts`（基点 develop = 5dbabc332b1960c4e5ae897b8556e39707cb9b7f）。

`kind` と `sessionId` は Framework が付ける。作者は `MessageWriter` へそれ以外の欄だけを渡す。

## kind ごとの照合

| kind | 必須の欄 | 任意の欄 | 正本との差 |
|---|---|---|---|
| `user_message` | `text` `from` `queued` | `attachments` `undelivered` | なし |
| `assistant_block` | `messageId` `index` `block`（`text`/`thinking`） `text` | `thinkingTokens` `parentToolUseId` | なし |
| `tool_call` | `toolUseId` `name` `input` | `parentToolUseId` `truncated` `originalBytes` | なし |
| `tool_result` | `toolUseId` `content` `isError` | `outcome`（`denied`/`interrupted`） `backgrounded`（true のみ） `parentToolUseId` `truncated` `originalBytes` | なし |
| `task` | `taskId` `phase`（`started`/`updated`/`notification`） | `toolUseId` `summary` `taskType` `backgrounded` `taskStatus` `ownedBySubagent`（true のみ） | なし |
| `status` | `state`（`starting`/`idle`/`running`/`waiting_ask`/`stopped`/`error`） | `permissionMode` `model` `cause`（`output`） `record`（true のみ） `stateOnly`（true のみ） | なし |
| `context` | `totalTokens` `percentage` | `windowTokens` `model` | なし |
| `result` | `type` | `finalText` `structuredOutput` `usage` `durationMs` `signal` `timedOut` `error` `reason` | `type` の値が違う（下記 1） |
| `notice` | `level`（`info`/`warn`/`error`） `code` `text` | `toolUseId` `agentId` | なし |

## 参照型の照合

| 型 | 正本 | 実装 | 差 |
|---|---|---|---|
| `ClientRef` | `kind` `id?` `label?` | 同じ | なし |
| `AttachmentRef` | `id` `name?` `mimeType?` | 同じ | なし |
| `RunUsage` | `contextTokens: number \| null` `contextWindow: number \| null` | 同じ | なし |
| `RunErrorCode` | Bantou の既存型を参照 | `string` | あり（下記 2） |

## 正本との差

1. `result.type`: 正本は `success | error | interrupted`、実装は `success | error | aborted`。Kuroco Issue #1（2026-12-24 更新）が「rc.2 の result は後続合意の aborted を維持」と定めているため、実装は変えない。
2. `RunErrorCode`: 正本は Bantou の `packages/agent-bridge/src/runtime/errors.ts` の型を参照する。実装は `string` で、空でない文字列である事だけを検査する。値の集合を Kuroco の契約に取り込むかは未確定（Sam の設計確定待ち）。

## 実行時検査（`validateMessagePayload` / `validateMessage`）

型に加えて、実装は次を検査する。正本には検査規則の記述が無い。

- 未知の欄を拒否する。必須の欄が無い・型が違う時も拒否する。値が `undefined` の欄は無い物として扱う。
- ID の欄（`messageId` `toolUseId` `parentToolUseId` `taskId` `agentId`、`tool_call.name`、`notice.code`、`ClientRef.kind`、`AttachmentRef.id`、`error.code`）は空でない文字列。
- `index` `thinkingTokens` `originalBytes` は 0 以上の整数。`totalTokens` `percentage` `windowTokens` `durationMs` と `RunUsage` の数値は 0 以上の有限数。
- `sessionId` は空でない文字列（`validateMessage`）。
- `input` `content` `structuredOutput` は検査しない（データとして自由）。
