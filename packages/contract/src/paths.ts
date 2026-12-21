/**
 * パック内の相対パス検証。絶対パス・`..`・空/`.`セグメント・バックスラッシュ・
 * スキーム（`:`）・NUL を拒否する。リンクの検出は展開側（runtime）の責務。
 */
export function checkPackRelativePath(p: string, extensions: readonly string[]): string | undefined {
  if (p.length === 0) return 'empty path'
  if (p.includes('\0')) return 'NUL in path'
  if (p.includes('\\')) return 'backslash in path'
  if (p.includes(':')) return 'scheme or drive letter in path'
  if (p.startsWith('/')) return 'absolute path'
  for (const seg of p.split('/')) {
    if (seg === '' ) return 'empty segment'
    if (seg === '.' || seg === '..') return 'dot segment'
  }
  if (!extensions.some((e) => p.endsWith(e))) return `extension must be one of ${extensions.join(',')}`
  return undefined
}

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
export const SHA256_PATTERN = /^[0-9a-f]{64}$/
