/**
 * パック内の相対パス検証。絶対パス・`..`・空/`.`セグメント・バックスラッシュ・
 * スキーム（`:`）・NUL を拒否する。リンクの検出は展開側（runtime）の責務。
 */
export function checkPackRelativePath(p: string, extensions: readonly string[]): string | undefined {
  if (p.length === 0) return 'empty path'
  if (!PATH_CHARS.test(p)) return 'path may contain only [A-Za-z0-9._/-]'
  if (p.startsWith('/')) return 'absolute path'
  for (const seg of p.split('/')) {
    if (seg === '' ) return 'empty segment'
    if (seg === '.' || seg === '..') return 'dot segment'
  }
  const base = p.slice(p.lastIndexOf('/') + 1)
  if (!extensions.some((e) => base.endsWith(e) && base.length > e.length)) return `extension must be one of ${extensions.join(',')}`
  return undefined
}

/** file: URL 化や URL 解決でずれない文字だけを許す（%・?・#・空白・制御文字・:・\\ を除く）。 */
const PATH_CHARS = /^[A-Za-z0-9._/-]+$/

export const SETTING_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/
export const SHA256_PATTERN = /^[0-9a-f]{64}$/
