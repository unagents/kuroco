// 利用側の公開入口。ここに列挙した物だけが @kuroco/runtime の公開 I/F。
// 旧 API（createKuroco ほか）は legacy.ts に保全してあり、この入口からは公開しない。
export { kuroco } from './sdk.js'
export type { AgentExports, AgentInfo, KurocoSDK, LoadAgentOptions, ModelKey, PlacementOptions, SdkConfig, SdkLimits } from './sdk.js'
export type { ModelInfo as AgentModelInfo } from './sdk.js'
export type { ResolveSourceAccess, SourceAccess } from './config.js'
