import { createGunzip } from 'node:zlib'
import { KurocoError, checkPackRelativePath } from '@kuroco/contract/dist/src/internal.js'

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

/** pax 拡張ヘッダーのうち適用する key。ほかの key（xattr・mtime など）は無視する。 */
const PAX_APPLIED = ['path', 'linkpath', 'size']
const utf8 = new TextDecoder('utf-8', { fatal: true })
function strictUtf8(b: Buffer, what: string): string {
  try { return utf8.decode(b) } catch { throw bad('tar_pax', `pax ${what} is not valid UTF-8`) }
}

/**
 * pax 拡張ヘッダーの中身（`<長さ> <key>=<値>` + 改行 の並び）を読む。長さの不一致は拒否する。
 * key と、適用する key の値は UTF-8 として検査する。無視する key の値は検査しない
 * （bsdtar は拡張属性を生のバイト列で書く）。
 */
function parsePax(data: Buffer): Map<string, string> {
  const out = new Map<string, string>()
  let p = 0
  while (p < data.length) {
    const sp = data.indexOf(32, p)
    if (sp === -1 || sp === p || sp - p > 10) throw bad('tar_pax', 'invalid pax record length')
    const ls = data.subarray(p, sp).toString('latin1')
    if (!/^[1-9][0-9]*$/.test(ls)) throw bad('tar_pax', 'invalid pax record length')
    const end = p + parseInt(ls, 10)
    if (end > data.length || end <= sp + 1 || data[end - 1] !== 10) throw bad('tar_pax', 'pax record length does not match')
    const body = data.subarray(sp + 1, end - 1)
    const eq = body.indexOf(61)
    if (eq <= 0) throw bad('tar_pax', 'pax record has no key')
    const key = strictUtf8(body.subarray(0, eq), 'key')
    if (PAX_APPLIED.includes(key)) out.set(key, strictUtf8(body.subarray(eq + 1), key))
    p = end
  }
  return out
}
function paxSize(v: string | undefined): number | undefined {
  if (v === undefined) return undefined
  if (!/^(0|[1-9][0-9]{0,14})$/.test(v)) throw bad('tar_pax', 'invalid pax size')
  return parseInt(v, 10)
}

/**
 * tar を展開せずに検査して、通常ファイルの一覧を返す。通常ファイルとディレクトリ以外
 * （ハード／シンボリックリンク、デバイス、GNU拡張ヘッダー）、絶対パス、`..`、重複、
 * ファイルとディレクトリの衝突、チェックサム不一致、途中で切れたものを拒否する。
 * pax 拡張ヘッダーは受け入れる: file ごとの 'x' の path・linkpath・size を適用し、適用後の値に
 * 同じ検査をかける（linkpath が付いた entry はリンクとして拒否）。'g'（全体）は path・linkpath・size を
 * 含む時だけ拒否する。pax ヘッダーも件数・サイズの制限に数える。
 * GNU の長い名前（'L'）も受け入れる: 中身（NUL 終端）を次の entry の名前にして同じ検査をかける。
 * pax の path と重なった時は pax を優先する。'L' も件数・サイズの制限に数える。
 * 長いリンク名（'K'）など、ほかの GNU 拡張ヘッダーは拒否する。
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
  let pax: Map<string, string> | undefined
  let longName: string | undefined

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
    const headerSize = octal(h.subarray(124, 136))
    off += 512
    if (++count > limits.maxEntries) throw bad('too_many_entries', 'entry count exceeds limit')
    if (type === 120 || type === 103) { // 'x'（次の entry 用）・'g'（全体）の pax 拡張ヘッダー
      if (pax !== undefined) throw bad('tar_pax', 'pax header is not followed by an entry')
      if (off + headerSize > tar.length) throw bad('tar_truncated', 'entry data is truncated')
      total += headerSize
      if (total > limits.maxExtractedBytes) throw bad('extracted_too_large', 'extracted size exceeds limit')
      const rec = parsePax(tar.subarray(off, off + headerSize))
      off += Math.ceil(headerSize / 512) * 512
      if (type === 103) {
        if (PAX_APPLIED.some((k) => rec.has(k))) throw bad('tar_pax', 'global pax header must not set path, linkpath or size')
      } else {
        pax = rec
      }
      continue
    }
    if (type === 76) { // 'L': GNU の長い名前。中身を次の entry の名前にする
      if (longName !== undefined) throw bad('tar_longname', 'GNU long name header is not followed by an entry')
      if (headerSize === 0) throw bad('tar_longname', 'GNU long name header is empty')
      if (off + headerSize > tar.length) throw bad('tar_truncated', 'entry data is truncated')
      total += headerSize
      if (total > limits.maxExtractedBytes) throw bad('extracted_too_large', 'extracted size exceeds limit')
      const raw = tar.subarray(off, off + headerSize)
      const z = raw.indexOf(0)
      const nameBytes = z === -1 ? raw : raw.subarray(0, z)
      // NUL 終端の後ろは NUL だけを許す
      if (nameBytes.length === 0 || (z !== -1 && !isZero(raw.subarray(z)))) throw bad('tar_longname', 'invalid GNU long name')
      try { longName = utf8.decode(nameBytes) } catch { throw bad('tar_longname', 'GNU long name is not valid UTF-8') }
      off += Math.ceil(headerSize / 512) * 512
      continue
    }
    const ext = pax
    pax = undefined
    const gnuName = longName
    longName = undefined
    if (ext?.has('linkpath')) throw bad('tar_entry_type', 'only regular files and directories are allowed (links are rejected)')
    const name = cstr(h.subarray(0, 100))
    // prefix を持つのは POSIX ustar（magic が `ustar\0`）だけ。GNU 形式（`ustar  \0`）のその位置は別の欄
    const prefix = h.subarray(257, 263).toString('latin1') === 'ustar\0' ? cstr(h.subarray(345, 500)) : ''
    // 優先は pax の path、次に GNU の長い名前、最後にヘッダーの名前
    const joined = ext?.get('path') ?? gnuName ?? (prefix !== '' ? `${prefix}/${name}` : name)
    // `tar -C dir .` の形（先頭の `./` と、ルートを指す `./` の entry）は正規化して受け入れる
    const full = joined.startsWith('./') ? joined.slice(2) : joined
    const size = paxSize(ext?.get('size')) ?? headerSize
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
      throw bad('tar_entry_type', 'only regular files and directories are allowed (links and GNU extended headers other than a long name are rejected)')
    }
  }
  if (!ended) throw bad('tar_truncated', 'missing end-of-archive marker')
  if (pax !== undefined) throw bad('tar_pax', 'pax header is not followed by an entry')
  if (longName !== undefined) throw bad('tar_longname', 'GNU long name header is not followed by an entry')
  return files
}
