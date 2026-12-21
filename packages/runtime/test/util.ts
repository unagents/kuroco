import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** contract の合成 fixture（dist/test から見た位置）。 */
export const FIXTURES = fileURLToPath(new URL('../../../contract/fixtures/', import.meta.url))

const NUL = String.fromCharCode(0)
const NL = String.fromCharCode(10)
/** import された事を記録する行。準備・照会でコードが走らない事と、版別ロードの確認に使う。 */
const MARK = `${NL};(globalThis.__kurocoLoads ??= []).push(ADAPTER_ID + '@' + ADAPTER_VERSION)${NL}`

/** prefix: ヘッダーの 345 バイト目からの欄に書く文字列。gnu: magic を旧 GNU 形式（ustar + 空白 2 つ + NUL）にする。 */
export interface TarEntry { path: string; data?: Buffer | string; type?: string; linkname?: string; prefix?: string; gnu?: boolean }

/** 試験用の最小 ustar ライター（異常なエントリも作れる）。 */
export function makeTar(entries: TarEntry[], opts: { badChecksum?: boolean } = {}): Buffer {
  const blocks: Buffer[] = []
  for (const e of entries) {
    const data = typeof e.data === 'string' ? Buffer.from(e.data) : (e.data ?? Buffer.alloc(0))
    const h = Buffer.alloc(512)
    h.write(e.path, 0, 100, 'utf8')
    h.write(`0000644${NUL}`, 100)
    h.write(`0000000${NUL}`, 108)
    h.write(`0000000${NUL}`, 116)
    h.write(data.length.toString(8).padStart(11, '0') + NUL, 124)
    h.write(`00000000000${NUL}`, 136)
    h.fill(' ', 148, 156)
    h.write(e.type ?? '0', 156)
    if (e.linkname !== undefined) h.write(e.linkname, 157, 100, 'utf8')
    h.write(e.gnu ? `ustar  ${NUL}` : `ustar${NUL}00`, 257)
    if (e.prefix !== undefined) h.write(e.prefix, 345, 155, 'utf8')
    let sum = 0
    for (const b of h) sum += b
    if (opts.badChecksum) sum += 1
    h.write(`${sum.toString(8).padStart(6, '0')}${NUL} `, 148)
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

/** fixture のパック1版を tar エントリにする。入口 `.mjs` には MARK を足す。 */
export function packEntries(version: string, target?: object): TarEntry[] {
  const out: TarEntry[] = []
  const walk = (dir: string, rel: string): void => {
    for (const d of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = rel === '' ? d.name : `${rel}/${d.name}`
      if (d.isDirectory()) { walk(join(dir, d.name), r); continue }
      const raw = readFileSync(join(dir, d.name))
      let data: Buffer = r.endsWith('.mjs') ? Buffer.concat([raw, Buffer.from(MARK)]) : raw
      if (target !== undefined && d.name === 'manifest.json') {
        // 試験する対象に合わせて manifest の targets を差し替える
        const m = JSON.parse(raw.toString('utf8')) as { targets: unknown[] }
        m.targets = [target]
        data = Buffer.from(JSON.stringify(m))
      }
      out.push({ path: r, data })
    }
  }
  walk(join(FIXTURES, 'packs', `v${version}`), '')
  return out
}

export interface Route { status?: number; body?: Buffer | string; headers?: Record<string, string> }
export interface Hit { path: string; authorization?: string }
export interface TestServer {
  origin: string
  port: number
  /** 試験用の自己署名証明書（PEM）。 */
  ca: string
  routes: Map<string, Route>
  hits: Hit[]
  count(path: string): number
  close(): Promise<void>
}

/** 試験用 HTTPS サーバー。鍵と証明書は毎回一時ディレクトリに作り、起動後に消す。 */
export async function startServer(): Promise<TestServer> {
  const d = mkdtempSync(join(tmpdir(), 'kuroco-tls-'))
  const key = join(d, 'key.pem')
  const crt = join(d, 'cert.pem')
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', crt, '-days', '2',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { stdio: 'ignore' })
  const ca = readFileSync(crt, 'utf8')
  const routes = new Map<string, Route>()
  const hits: Hit[] = []
  const srv = createServer({ key: readFileSync(key), cert: ca }, (req, res) => {
    const path = req.url ?? ''
    const a = req.headers.authorization
    hits.push(a !== undefined ? { path, authorization: a } : { path })
    const r = routes.get(path)
    if (!r) { res.writeHead(404); res.end(); return }
    res.writeHead(r.status ?? 200, r.headers ?? {})
    res.end(r.body ?? '')
  })
  await new Promise<void>((ok) => { srv.listen(0, '127.0.0.1', () => ok()) })
  rmSync(d, { recursive: true, force: true })
  const port = (srv.address() as AddressInfo).port
  return {
    origin: `https://127.0.0.1:${port}`,
    port,
    ca,
    routes,
    hits,
    count: (p) => hits.filter((h) => h.path === p).length,
    close: () => new Promise<void>((ok) => { srv.closeAllConnections?.(); srv.close(() => ok()) }),
  }
}
