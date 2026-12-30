import { layout } from '../../../src/templates/html.ts'
import { STYLE } from './style.ts'

const encoder = new TextEncoder()

const COMMON_HEADERS = {
  // 編集や削除がすぐ見えるよう短くし、変わっていなければ ETag で本文を省く
  'Cache-Control': 'public, max-age=60',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
}

export async function htmlResponse(request: Request, body: string, status = 200, headers: Record<string, string> = {}): Promise<Response> {
  return respond(request, body, status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': await contentSecurityPolicy(),
    ...headers,
  })
}

export function feedResponse(request: Request, body: string): Promise<Response> {
  return respond(request, body, 200, { 'Content-Type': 'application/rss+xml; charset=utf-8' })
}

async function respond(request: Request, body: string, status: number, extra: Record<string, string>): Promise<Response> {
  const headers = { ...COMMON_HEADERS, ...extra }
  if (status !== 200) return new Response(body, { status, headers })
  // 配信時に圧縮されても使えるよう、弱い ETag にする
  const etag = `W/"${(await sha256(body)).slice(0, 22)}"`
  const known = (request.headers.get('If-None-Match') ?? '').split(',').map((value) => value.trim())
  const unchanged = known.includes('*') || known.some((value) => value.replace(/^(?:W\/)?/, 'W/') === etag)
  return new Response(unchanged ? null : body, { status: unchanged ? 304 : 200, headers: { ...headers, ETag: etag } })
}

async function sha256(text: string): Promise<string> {
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))))
}

let policy: string | undefined

/**
 * layout() のインラインスクリプトを、ハッシュで許可する。ハッシュは実際の出力から求めるので、
 * layout() を変えても直す必要はない。接続先は Google Analytics 4（Google シグナルを含む）に要るもの。
 */
async function contentSecurityPolicy(): Promise<string> {
  if (policy) return policy
  const page = layout({ title: '', url: '', ogImage: '' }, '')
  const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]!)
  const hashes = await Promise.all([...scripts, STYLE].map(async (source) => `'sha256-${await sha256(source)}'`))
  const google = 'https://*.google-analytics.com https://*.googletagmanager.com'
  policy = [
    "default-src 'none'",
    `script-src 'self' https://*.googletagmanager.com ${hashes.slice(0, -1).join(' ')}`,
    `style-src 'self' ${hashes.at(-1)}`,
    // 投稿には外部の画像を載せられる
    "img-src 'self' https: http:",
    `connect-src 'self' ${google} https://*.analytics.google.com https://*.g.doubleclick.net https://*.google.com`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')
  return policy
}
