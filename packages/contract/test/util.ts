import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { AgentPlugin, RunEvent, RunHandle } from '../src/internal.js'

export const FIXTURES = fileURLToPath(new URL('../../fixtures/', import.meta.url))

export function readJson(rel: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, rel), 'utf8'))
}

export function listJson(relDir: string): string[] {
  return readdirSync(join(FIXTURES, relDir)).filter((f) => f.endsWith('.json')).sort().map((f) => `${relDir}/${f}`)
}

/** パックの固定入口を file: URL で動的 import する（runtime のロードと同じ形）。 */
export async function loadPlugin(packVersion: string, short: string): Promise<AgentPlugin> {
  const p = join(FIXTURES, 'packs', `v${packVersion}`, 'plugins', short, 'index.mjs')
  const mod = (await import(pathToFileURL(p).href)) as { default: AgentPlugin }
  return mod.default
}

export interface Collected {
  events: unknown[]
  error?: unknown
}

export async function collect(h: RunHandle): Promise<Collected> {
  const events: unknown[] = []
  try {
    for await (const e of h.events) events.push(e as RunEvent)
  } catch (error) {
    return { events, error }
  }
  return { events }
}

export const noopDeps = { log: () => {} }
