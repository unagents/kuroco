import assert from 'node:assert/strict'

export interface Case { name: string; fn: () => void | Promise<void> }
const cases: Case[] = []

export function test(name: string, fn: () => void | Promise<void>): void {
  cases.push({ name, fn })
}

export async function runAll(): Promise<number> {
  let failed = 0
  for (const c of cases) {
    try {
      await c.fn()
      console.log(`ok   ${c.name}`)
    } catch (e) {
      failed++
      console.log(`FAIL ${c.name}\n     ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`)
    }
  }
  console.log(`\n${cases.length - failed}/${cases.length} passed`)
  return failed
}

export { assert }
