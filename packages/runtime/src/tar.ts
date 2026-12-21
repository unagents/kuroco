import { createGunzip } from 'node:zlib'
import { KurocoError, checkPackRelativePath } from '@kuroco/contract'

export interface PackFile { path: string; data: Buffer }
export interface TarLimits { maxExtractedBytes: number; maxEntries: number }

const bad = (code: string, message: string): KurocoError => new KurocoError('integrity', code, message)

/** 出力が上限を超えた時点で打ち切る gunzip。 */
export function gunzipLimited(buf: Buffer, max: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const gz = createGunzip()
    const chunks: Buffer[] = []
    let n = 0
    let done = false
    gz.on('data', (c: Buffer) => {
      if (done) return
      n += c.length
      if (n > max) { done = true; gz.destroy(); reject(bad('extracted_too_large', 'extracted size exceeds limit')); return }
      chunks.push(c)
    })
    gz.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)) } })
    gz.on('error', () => { if (!done) { done = true; reject(bad('invalid_gzip', 'archive is not valid gzip')) } })
    gz.end(buf)
  })
}

function isZero(b: Buffer): boolean {
  for (let i = 0; i < b.length; i++) if (b[i] !== 0) return false
  return true
}
function cstr(b: Buffer): string {
  const z = b.indexOf(0)
  return b.subarray(0, z === -1 ? b.length : z).toString('utf8')
}
function octal(b: Buffer): number {
  const s = cstr(b).trim()
  if (!/^[0-7]+$/.test(s)) throw bad('tar_format', 'invalid numeric field')
  return parseInt(s, 8)
}

/**
 * tar を展開せずに検査して、通常ファイルの一覧を返す。通常ファイルとディレクトリ以外
 * （ハード／シンボリックリンク、デバイス、pax・GNU拡張ヘッダー）、絶対パス、`..`、重複、
 * ファイルとディレクトリの衝突、チェックサム不一致、途中で切れたものを拒否する。
 * 権限ビットは使わない。スクリプトは実行しない。
 */
export function parseTar(tar: Buffer, limits: TarLimits): PackFile[] {
  if (tar.length % 512 !== 0) throw bad('tar_truncated', 'tar size is not a multiple of 512')
  const files: PackFile[] = []
  const seen = new Map<string, 'file' | 'dir' | 'implicit'>()
  let total = 0
  let count = 0
  let off = 0
  let ended = false

  const register = (path: string, kind: 'file' | 'dir'): void => {
    const err = checkPackRelativePath(path, [''])
    if (err) throw bad('tar_path', `rejected path in archive: ${err}`)
    const key = path.toLowerCase()
    const parts = key.split('/')
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/')
      const p = seen.get(parent)
      if (p === 'file') throw bad('tar_duplicate', 'file and directory share a path')
      if (p === undefined) seen.set(parent, 'implicit')
    }
    const cur = seen.get(key)
    if (cur !== undefined && !(kind === 'dir' && cur === 'implicit')) throw bad('tar_duplicate', 'duplicate path in archive')
    seen.set(key, kind)
  }

  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512)
    if (isZero(h)) {
      if (!isZero(tar.subarray(off))) throw bad('tar_format', 'data after end of archive')
      ended = true
      break
    }
    let sum = 0
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : (h[i] ?? 0)
    if (octal(h.subarray(148, 156)) !== sum) throw bad('tar_checksum', 'header checksum mismatch')
    const type = h[156] ?? 0
    const name = cstr(h.subarray(0, 100))
    const prefix = h.subarray(257, 262).toString('latin1') === 'ustar' ? cstr(h.subarray(345, 500)) : ''
    const joined = prefix !== '' ? `${prefix}/${name}` : name
    // `tar -C dir .` の形（先頭の `./` と、ルートを指す `./` の entry）は正規化して受け入れる
    const full = joined.startsWith('./') ? joined.slice(2) : joined
    const size = octal(h.subarray(124, 136))
    off += 512
    if (++count > limits.maxEntries) throw bad('too_many_entries', 'entry count exceeds limit')
    if (type === 53) { // '5' directory
      if (size !== 0) throw bad('tar_format', 'directory with data')
      const d = full.endsWith('/') ? full.slice(0, -1) : full
      if (d === '' || d === '.') continue // アーカイブのルート
      register(d, 'dir')
    } else if (type === 48 || type === 0) { // '0' or NUL: regular file
      register(full, 'file')
      if (off + size > tar.length) throw bad('tar_truncated', 'entry data is truncated')
      total += size
      if (total > limits.maxExtractedBytes) throw bad('extracted_too_large', 'extracted size exceeds limit')
      files.push({ path: full, data: tar.subarray(off, off + size) })
      off += Math.ceil(size / 512) * 512
    } else {
      throw bad('tar_entry_type', 'only regular files and directories are allowed (links and extended headers are rejected)')
    }
  }
  if (!ended) throw bad('tar_truncated', 'missing end-of-archive marker')
  return files
}
