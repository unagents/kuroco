import { SCHEMA_VERSION } from './version.js'
import { checkPackRelativePath, PLUGIN_ID_PATTERN, SHA256_PATTERN, VERSION_PATTERN } from './paths.js'
import {
  IssueCollector, checkSchemaVersion, isObject, join, rejectUnknownKeys, reqArray, reqString, type Validation,
} from './result.js'
import { checkTarget, targetKey, type Target } from './target.js'

export interface VersionEntry {
  version: string
  target: Target
  /** `https://` の絶対URL、または版一覧からの相対参照。いずれも `.tar.gz`。 */
  archive: string
  /** アーカイブのSHA-256（小文字16進64桁）。 */
  sha256: string
  pluginIds: string[]
}

/** 許可済みHTTPS版一覧JSON。 */
export interface VersionList {
  schemaVersion: typeof SCHEMA_VERSION
  versions: VersionEntry[]
}

function checkArchiveRef(ref: string): string | undefined {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(ref)) {
    if (!ref.startsWith('https://')) return 'archive URL must be https'
    let u: URL
    try { u = new URL(ref) } catch { return 'invalid archive URL' }
    if (/^https:\/\/[^/?#]*@/.test(ref)) return 'credentials in archive URL'
    if (u.search !== '' || u.hash !== '' || ref.includes('?') || ref.includes('#')) return 'query or fragment in archive URL'
    if (ref.includes('\\') || /%2e|%2f|%5c/i.test(ref)) return 'encoded or backslash path in archive URL'
    if (u.pathname.split('/').some((s) => s === '..' || s === '.') || ref.split('/').slice(3).some((s) => s === '..' || s === '.')) return 'dot segment in archive URL'
    if (!u.pathname.endsWith('.tar.gz')) return 'archive must be .tar.gz'
    return undefined
  }
  if (ref.startsWith('//')) return 'scheme-relative archive reference'
  return checkPackRelativePath(ref, ['.tar.gz'])
}

export function validateVersionList(input: unknown): Validation<VersionList> {
  const c = new IssueCollector()
  if (!isObject(input)) { c.add('', 'type', 'version list must be an object'); return c.done(() => undefined as never) }
  rejectUnknownKeys(c, '', input, ['schemaVersion', 'versions'])
  checkSchemaVersion(c, input, SCHEMA_VERSION)
  const out: VersionEntry[] = []
  const arr = reqArray(c, '', input, 'versions')
  if (arr) {
    const seen = new Set<string>()
    arr.forEach((e, i) => {
      const p = join('versions', i)
      if (!isObject(e)) { c.add(p, 'type', 'entry must be an object'); return }
      const before = c.issues.length
      rejectUnknownKeys(c, p, e, ['version', 'target', 'archive', 'sha256', 'pluginIds'])
      const version = reqString(c, p, e, 'version')
      if (version !== undefined && !VERSION_PATTERN.test(version)) c.add(join(p, 'version'), 'version', 'version must be semver (x.y.z[-pre])')
      const target = checkTarget(c, join(p, 'target'), e['target'])
      const archive = reqString(c, p, e, 'archive')
      if (archive !== undefined) {
        const err = checkArchiveRef(archive)
        if (err) c.add(join(p, 'archive'), 'archive', err)
      }
      const sha256 = reqString(c, p, e, 'sha256')
      if (sha256 !== undefined && !SHA256_PATTERN.test(sha256)) c.add(join(p, 'sha256'), 'sha256', 'sha256 must be 64 lowercase hex')
      const ids: string[] = []
      const idsArr = reqArray(c, p, e, 'pluginIds')
      if (idsArr) {
        if (idsArr.length === 0) c.add(join(p, 'pluginIds'), 'empty', 'pluginIds must not be empty')
        const seenIds = new Set<string>()
        idsArr.forEach((id, j) => {
          const ip = join(join(p, 'pluginIds'), j)
          if (typeof id !== 'string' || !PLUGIN_ID_PATTERN.test(id)) c.add(ip, 'plugin_id', 'invalid pluginId')
          else if (seenIds.has(id)) c.add(ip, 'duplicate', `duplicate pluginId: ${id}`)
          else { seenIds.add(id); ids.push(id) }
        })
      }
      if (version !== undefined && target) {
        const key = `${version}@${targetKey(target)}`
        if (seen.has(key)) c.add(p, 'duplicate', `duplicate entry for ${key}`)
        seen.add(key)
      }
      if (c.issues.length === before && version && target && archive && sha256) {
        out.push({ version, target, archive, sha256, pluginIds: ids })
      }
    })
  }
  return c.done(() => ({ schemaVersion: SCHEMA_VERSION, versions: out }))
}
