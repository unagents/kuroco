#!/usr/bin/env node
/**
 * ビルド済みの候補（manifest.json と入口ファイル）を、Kuroco の版一覧 + tar.gz の形にローカルで梱包する。
 *   node scripts/pack-candidate.mjs --dir <候補のディレクトリ> --out <出力先> [--version 0.0.0]
 * 出力: <out>/<agent>/versions.json、<agent>-<version>.tar.gz、source.json（ビルド元の commit。版一覧とは別に持つ）。
 * 出力先は .gitignore 済みの .local/ を使う（非公開の候補の中身を repo に入れない）。
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : undefined }
const dir = resolve(arg('dir') ?? '')
const out = resolve(arg('out') ?? '')
if (!arg('dir') || !arg('out')) { console.error('usage: pack-candidate.mjs --dir <dir> --out <out> [--version x.y.z]'); process.exit(2) }

const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
const entryRel = String(manifest.entry).replace(/^\.\//, '')
if (!existsSync(join(dir, entryRel))) { console.error(`入口ファイルが無い（先にビルドする）: ${manifest.entry}`); process.exit(1) }
let version = arg('version')
if (!version) { try { version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version } catch { /* 無ければ既定 */ } }
version ||= '0.0.0'

const git = (...a) => { try { return execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return null } }
const commit = git('rev-parse', 'HEAD')
const dirty = (git('status', '--porcelain', '--', '.') ?? '') !== ''

const stage = mkdtempSync(join(tmpdir(), 'kuroco-pack-'))
try {
  for (const f of ['manifest.json', entryRel]) { mkdirSync(dirname(join(stage, f)), { recursive: true }); cpSync(join(dir, f), join(stage, f)) }
  const agentOut = join(out, manifest.agent)
  mkdirSync(agentOut, { recursive: true })
  const name = `${manifest.agent}-${version}.tar.gz`
  execFileSync('tar', ['--format', 'ustar', '-czf', join(agentOut, name), '-C', stage, 'manifest.json', entryRel], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
  const sha256 = createHash('sha256').update(readFileSync(join(agentOut, name))).digest('hex')
  writeFileSync(join(agentOut, 'versions.json'), JSON.stringify({ schemaVersion: 1, versions: [{ version, target: { os: process.platform, cpu: process.arch }, archive: name, sha256, pluginIds: [manifest.agent] }] }, null, 2) + '\n')
  const nodeModules = [join(dir, 'node_modules')].find((p) => existsSync(p)) ?? null
  writeFileSync(join(agentOut, 'source.json'), JSON.stringify({ agent: manifest.agent, sourceDir: dir, commit, dirty, packedAt: new Date().toISOString(), nodeModules }, null, 2) + '\n')
  console.log(JSON.stringify({ agent: manifest.agent, version, sha256, commit, dirty, versionList: join(agentOut, 'versions.json') }))
} finally {
  rmSync(stage, { recursive: true, force: true })
}
