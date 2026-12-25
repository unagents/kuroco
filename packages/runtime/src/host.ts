import { readFileSync } from 'node:fs'
import type { Target } from '@kuroco/contract/dist/src/internal.js'

interface Report { header?: { glibcVersionRuntime?: unknown }; sharedObjects?: unknown }

/** linux の libc。判定できなければ undefined（libc を要求する対象は未対応になる）。 */
function detectLibc(): Target['libc'] {
  try {
    const rep = (process as unknown as { report?: { getReport?: () => unknown } }).report?.getReport?.() as Report | undefined
    if (typeof rep?.header?.glibcVersionRuntime === 'string') return 'glibc'
    const so = rep?.sharedObjects
    if (Array.isArray(so) && so.some((s) => typeof s === 'string' && s.includes('musl'))) return 'musl'
  } catch { /* 次の方法へ */ }
  try {
    const ldd = readFileSync('/usr/bin/ldd', 'utf8')
    if (ldd.includes('musl')) return 'musl'
    if (ldd.includes('GNU C Library') || ldd.includes('GLIBC')) return 'glibc'
  } catch { /* 判定できない */ }
  return undefined
}

/** 実行中のプロセスの対象。os・cpu は `process.platform`・`process.arch`、runtime は node か bun。libc は linux だけで調べる。 */
export function detectHostTarget(): Target {
  const t = { os: process.platform as Target['os'], cpu: process.arch as Target['cpu'] } as Target
  t.runtime = (globalThis as { Bun?: unknown }).Bun !== undefined ? 'bun' : 'node'
  if (process.platform === 'linux') {
    const libc = detectLibc()
    if (libc !== undefined) t.libc = libc
  }
  return t
}

/** 準備済みの対象がこのホストで動くか。os・cpu は一致、libc・runtime は対象が指定した時だけ一致を求める。 */
export function hostSupports(host: Target, t: Target): boolean {
  return t.os === host.os && t.cpu === host.cpu
    && (t.libc === undefined || t.libc === host.libc)
    && (t.runtime === undefined || t.runtime === host.runtime)
}
