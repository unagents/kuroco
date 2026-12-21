import { IssueCollector, isObject, join, rejectUnknownKeys, type JsonObject } from './result.js'

/** `process.platform` の値。 */
export const OS_VALUES = ['aix', 'android', 'darwin', 'freebsd', 'linux', 'openbsd', 'sunos', 'win32'] as const
/** `process.arch` の値。 */
export const CPU_VALUES = ['arm', 'arm64', 'ia32', 'loong64', 'mips', 'mipsel', 'ppc64', 'riscv64', 's390x', 'x64'] as const
export const LIBC_VALUES = ['glibc', 'musl'] as const
export const RUNTIME_VALUES = ['node', 'bun'] as const

export interface Target {
  os: (typeof OS_VALUES)[number]
  cpu: (typeof CPU_VALUES)[number]
  /** 必要なlibc。不要なら省略。 */
  libc?: (typeof LIBC_VALUES)[number]
  /** 必要なランタイム。不要なら省略。 */
  runtime?: (typeof RUNTIME_VALUES)[number]
}

function enumField(c: IssueCollector, path: string, o: JsonObject, key: string, values: readonly string[], required: boolean): string | undefined {
  const v = o[key]
  if (v === undefined) {
    if (required) c.add(join(path, key), 'required', `${key} is required`)
    return undefined
  }
  if (typeof v !== 'string' || !values.includes(v)) {
    c.add(join(path, key), 'enum', `${key} must be one of ${values.join('|')}`)
    return undefined
  }
  return v
}

export function checkTarget(c: IssueCollector, path: string, v: unknown): Target | undefined {
  if (!isObject(v)) { c.add(path, 'type', 'target must be an object'); return undefined }
  const before = c.issues.length
  rejectUnknownKeys(c, path, v, ['os', 'cpu', 'libc', 'runtime'])
  const os = enumField(c, path, v, 'os', OS_VALUES, true)
  const cpu = enumField(c, path, v, 'cpu', CPU_VALUES, true)
  const libc = enumField(c, path, v, 'libc', LIBC_VALUES, false)
  const runtime = enumField(c, path, v, 'runtime', RUNTIME_VALUES, false)
  if (c.issues.length > before) return undefined
  const t = { os, cpu } as Target
  if (libc !== undefined) t.libc = libc as Target['libc'] & string
  if (runtime !== undefined) t.runtime = runtime as Target['runtime'] & string
  return t
}

/** ターゲットの同一性キー。版別保管の分離キーの一部になる。 */
export function targetKey(t: Target): string {
  return [t.os, t.cpu, t.libc ?? '-', t.runtime ?? '-'].join('/')
}
