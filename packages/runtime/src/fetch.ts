import { request } from 'node:https'
import { KurocoError } from '@kuroco/contract/dist/src/internal.js'
import { isObj, type ResolveSourceAccess, type SourceAccess } from './config.js'

const REDIRECTS = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 5

export const aborted = (): KurocoError => new KurocoError('aborted', 'aborted', 'operation aborted')
export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** HTTPS以外・URL内の資格情報を拒否する。 */
export function checkHttpsUrl(raw: string): URL {
  let u: URL
  try { u = new URL(raw) } catch { throw new KurocoError('fetch', 'invalid_url', 'invalid URL') }
  if (u.protocol !== 'https:') throw new KurocoError('fetch', 'not_https', 'only https is allowed')
  if (u.username !== '' || u.password !== '') throw new KurocoError('fetch', 'url_credentials', 'credentials in URL are not allowed')
  return u
}

function normalizeAccess(a: unknown): SourceAccess {
  if (!isObj(a) || typeof a['allowed'] !== 'boolean') throw new KurocoError('fetch', 'invalid_source_access', 'resolveSourceAccess must return { allowed }')
  if (a['allowed'] !== true) return { allowed: false }
  const out: { allowed: true; headers?: Record<string, string>; ca?: string } = { allowed: true }
  const h = a['headers']
  if (h !== undefined) {
    if (!isObj(h) || Object.values(h).some((v) => typeof v !== 'string')) throw new KurocoError('fetch', 'invalid_source_access', 'headers must be a string map')
    out.headers = { ...(h as Record<string, string>) }
  }
  const ca = a['ca']
  if (ca !== undefined) {
    if (typeof ca !== 'string') throw new KurocoError('fetch', 'invalid_source_access', 'ca must be a PEM string')
    out.ca = ca
  }
  return out
}

interface Once { status: number; location?: string; body?: Buffer; tooLarge?: boolean }

function getOnce(url: URL, access: { headers?: Record<string, string>; ca?: string }, maxBytes: number, signal?: AbortSignal): Promise<Once> {
  return new Promise<Once>((resolve, reject) => {
    const req = request(url, {
      method: 'GET',
      agent: false,
      headers: { ...(access.headers ?? {}) },
      ...(access.ca !== undefined ? { ca: access.ca } : {}),
      ...(signal ? { signal } : {}),
    }, (res) => {
      const status = res.statusCode ?? 0
      if (status !== 200) {
        res.resume()
        const loc = res.headers.location
        resolve(loc !== undefined ? { status, location: loc } : { status })
        return
      }
      const chunks: Buffer[] = []
      let n = 0
      let over = false
      res.on('data', (c: Buffer) => {
        if (over) return
        n += c.length
        if (n > maxBytes) { over = true; req.destroy(); resolve({ status, tooLarge: true }); return }
        chunks.push(c)
      })
      res.on('end', () => { if (!over) resolve({ status, body: Buffer.concat(chunks) }) })
      res.on('error', (e) => { if (!over) reject(e) })
    })
    req.on('error', reject)
    req.end()
  })
}

/**
 * 許可済みHTTPSからの取得。リダイレクトは自前で追い、各段のURLを `resolveSourceAccess` に
 * 通す。認証ヘッダーはそのURL用に返されたものだけを付ける（許可外・HTTPS以外へは渡さない）。
 */
export async function fetchAllowed(
  raw: string, resolve: ResolveSourceAccess, maxBytes: number, tooLarge: () => KurocoError, signal?: AbortSignal,
): Promise<Buffer> {
  let url = checkHttpsUrl(raw)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (signal?.aborted) throw aborted()
    let access: SourceAccess
    try { access = normalizeAccess(await resolve(url.href)) } catch (e) {
      if (e instanceof KurocoError) throw e
      throw new KurocoError('fetch', 'source_access_failed', errText(e), { cause: e })
    }
    if (!access.allowed) throw new KurocoError('fetch', 'source_not_allowed', `source not allowed: ${url.origin}`)
    let r: Once
    try { r = await getOnce(url, access, maxBytes, signal) } catch (e) {
      if (signal?.aborted) throw aborted()
      throw new KurocoError('fetch', 'network', errText(e), { cause: e })
    }
    if (r.tooLarge) throw tooLarge()
    if (r.status === 200 && r.body) return r.body
    if (REDIRECTS.has(r.status) && r.location !== undefined) {
      let next: URL
      try { next = new URL(r.location, url) } catch { throw new KurocoError('fetch', 'invalid_redirect', 'invalid redirect location') }
      url = checkHttpsUrl(next.href)
      continue
    }
    throw new KurocoError('fetch', 'http_status', `unexpected HTTP status ${r.status}`)
  }
  throw new KurocoError('fetch', 'too_many_redirects', 'too many redirects')
}
