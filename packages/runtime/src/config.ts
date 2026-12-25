import { isAbsolute } from 'node:path'
import { KurocoError, type LogEntry } from '@kuroco/contract/dist/src/internal.js'

/** 圧縮・展開サイズ・件数の上限。すべて有限の正の整数で必須（仕様 §3）。 */
export interface StoreLimits {
  maxVersionListBytes: number
  maxArchiveBytes: number
  maxExtractedBytes: number
  maxEntries: number
}

export interface StoreConfig {
  /** 版別ストアの絶対パス。 */
  dir: string
  limits: StoreLimits
}

/** 取得先1件への可否と、そのURLにだけ付ける認証ヘッダー・CA。 */
export type SourceAccess =
  | { allowed: true; headers?: Record<string, string>; ca?: string }
  | { allowed: false }

/** 版一覧・アーカイブ・リダイレクト先のURLごとに呼ばれる。 */
export type ResolveSourceAccess = (url: string) => SourceAccess | Promise<SourceAccess>

export interface KurocoOptions {
  store: StoreConfig
  resolveSourceAccess: ResolveSourceAccess
  log: (entry: LogEntry) => void
}

const LIMIT_KEYS = ['maxVersionListBytes', 'maxArchiveBytes', 'maxExtractedBytes', 'maxEntries'] as const

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

export function validateOptions(o: unknown): KurocoOptions {
  const bad = (m: string): KurocoError => new KurocoError('unsupported', 'invalid_config', m)
  if (!isObj(o)) throw bad('options must be an object')
  for (const k of Object.keys(o)) if (!['store', 'resolveSourceAccess', 'log'].includes(k)) throw bad(`unknown option: ${k}`)
  const store = o['store']
  if (!isObj(store)) throw bad('store must be an object')
  const dir = store['dir']
  if (typeof dir !== 'string' || !isAbsolute(dir)) throw bad('store.dir must be an absolute path')
  const limits = store['limits']
  if (!isObj(limits)) throw bad('store.limits is required')
  const out = {} as StoreLimits
  for (const k of LIMIT_KEYS) {
    const v = limits[k]
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) throw bad(`store.limits.${k} must be a finite positive integer`)
    out[k] = v
  }
  const resolveSourceAccess = o['resolveSourceAccess']
  if (typeof resolveSourceAccess !== 'function') throw bad('resolveSourceAccess must be a function')
  const log = o['log']
  if (typeof log !== 'function') throw bad('log must be a function')
  return {
    store: { dir, limits: out },
    resolveSourceAccess: resolveSourceAccess as ResolveSourceAccess,
    log: log as (entry: LogEntry) => void,
  }
}
