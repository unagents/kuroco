/** 本パッケージが表す作者向け契約の最新の版。 */
export const CONTRACT_VERSION = 2 as const
/** runtime が扱える契約版。manifest.contractVersion と照合する（仕様 §6.7）。 */
export const SUPPORTED_CONTRACT_VERSIONS = [1, 2] as const
export const SCHEMA_VERSION = 1 as const
