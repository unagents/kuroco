import {
  KurocoError, targetKey, validateManifest, validatePackIndex,
  type PluginManifest, type SchemaIssue, type Target,
} from '@kuroco/contract/dist/src/internal.js'

/** パックのルート索引のファイル名。 */
export const ROOT_INDEX = 'index.json'

export interface ValidatedPack {
  /** 索引の並び順。 */
  manifests: Map<string, PluginManifest>
}

export const issuesText = (issues: SchemaIssue[]): string => issues.map((i) => `${i.path}:${i.code}`).join(', ')

function parseJson(buf: Buffer, code: string, what: string): unknown {
  try { return JSON.parse(buf.toString('utf8')) } catch { throw new KurocoError('contract', code, `${what} is not valid JSON`) }
}

/**
 * パックの中身（索引・manifest・入口の存在）を、コードを読み込まずに検証する。
 * 版一覧の記載（pluginId・版・ターゲット）との一致も確かめる。
 */
export function validatePack(
  read: (rel: string) => Buffer | undefined,
  want: { version: string; target: Target; pluginIds: readonly string[] },
): ValidatedPack {
  const idxRaw = read(ROOT_INDEX)
  if (!idxRaw) throw new KurocoError('contract', 'index_missing', `${ROOT_INDEX} not found in pack`)
  const idx = validatePackIndex(parseJson(idxRaw, 'invalid_index', ROOT_INDEX))
  if (!idx.ok) throw new KurocoError('contract', 'invalid_index', issuesText(idx.issues))
  const ids = Object.keys(idx.value.plugins)
  const listed = [...want.pluginIds].sort()
  if (JSON.stringify([...ids].sort()) !== JSON.stringify(listed)) {
    throw new KurocoError('contract', 'plugin_ids_mismatch', 'pluginIds in pack index differ from the version list')
  }
  const tkey = targetKey(want.target)
  const manifests = new Map<string, PluginManifest>()
  for (const id of ids) {
    const rel = idx.value.plugins[id]
    const raw = rel === undefined ? undefined : read(rel)
    if (!raw) throw new KurocoError('contract', 'manifest_missing', `manifest not found for ${id}`)
    const m = validateManifest(parseJson(raw, 'invalid_manifest', `manifest of ${id}`))
    if (!m.ok) throw new KurocoError('contract', 'invalid_manifest', `${id}: ${issuesText(m.issues)}`)
    if (m.value.pluginId !== id) throw new KurocoError('contract', 'plugin_id_mismatch', `manifest pluginId ${m.value.pluginId} != index ${id}`)
    if (m.value.version !== want.version) throw new KurocoError('contract', 'version_mismatch', `manifest version ${m.value.version} != ${want.version}`)
    if (!m.value.targets.some((t) => targetKey(t) === tkey)) throw new KurocoError('unsupported', 'target_unsupported', `${id} does not support target ${tkey}`)
    if (read(m.value.entrypoint) === undefined) throw new KurocoError('contract', 'entrypoint_missing', `entrypoint not found for ${id}`)
    manifests.set(id, m.value)
  }
  return { manifests }
}
