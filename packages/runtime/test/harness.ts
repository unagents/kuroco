import assert from 'node:assert/strict'

export interface Case { name: string; fn: () => void | Promise<void>; skip?: string }
const cases: Case[] = []

/** skip に理由を渡すと実行せず、skip として数える（pass には数えない）。 */
export function test(name: string, fn: () => void | Promise<void>, opt: { skip?: string | false } = {}): void {
  cases.push(typeof opt.skip === 'string' ? { name, fn, skip: opt.skip } : { name, fn })
}

export async function runAll(): Promise<number> {
  let failed = 0
  let skipped = 0
  for (const c of cases) {
    if (c.skip !== undefined) {
      skipped++
      console.log(`skip ${c.name} (${c.skip})`)
      continue
    }
    try {
      await c.fn()
      console.log(`ok   ${c.name}`)
    } catch (e) {
      failed++
      console.log(`FAIL ${c.name}\n     ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`)
    }
  }
  const ran = cases.length - skipped
  console.log(`\n${ran - failed}/${ran} passed, ${skipped} skipped`)
  return failed
}

export { assert }
