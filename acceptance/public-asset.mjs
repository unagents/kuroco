// 新しい公開 I/F の独立受入で使う合成 agent の配布物（manifest.json と入口 1 file）を作る。
// plugin は、repo の外へ入れた候補アーカイブの @kuroco/contract を file: URL で import する（repo のソースは参照しない）。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// 認証の共通契約（#23）で公開入口へ足した export を含む。packages/contract/test/framework.ts の PUBLIC_EXPORTS と同じ並び
export const PUBLIC_CONTRACT_EXPORTS = [
  'AUTH_ERRORS', 'AUTH_EXPORT_NAME', 'AUTH_INTERACTION_KINDS', 'AUTH_STATES', 'KurocoError', 'MESSAGE_KINDS', 'authError', 'defineAuth',
  'defineModel', 'validateAuthInput', 'validateAuthSchema', 'validateAuthStatus', 'validateMessage',
]
const AGENT = 'public-agent'
const MODELS = [{ key: 'Model P', value: 'model_p', contextWindow: 200000 }, { key: 'Model Q', value: 'model_q' }]
const DEFAULT_MODEL = 'Model P'

export function publicAsset(hostDir) {
  const contractUrl = pathToFileURL(join(hostDir, 'node_modules', '@kuroco', 'contract', 'dist', 'src', 'index.js')).href
  const template = readFileSync(fileURLToPath(new URL('./public-agent.template.mjs', import.meta.url)), 'utf8')
  if (template.split('__CONTRACT_URL__').length !== 2) throw new Error('public-agent.template.mjs: __CONTRACT_URL__ はちょうど 1 か所')
  const manifest = { version: '1.0.0', agents: { [AGENT]: { entry: './agent.mjs', models: MODELS, defaultModel: DEFAULT_MODEL } } }
  return {
    agent: AGENT,
    models: MODELS,
    defaultModel: DEFAULT_MODEL,
    entries: [
      { path: 'manifest.json', data: JSON.stringify(manifest) },
      { path: 'agent.mjs', data: template.replace('__CONTRACT_URL__', () => contractUrl) },
    ],
  }
}
