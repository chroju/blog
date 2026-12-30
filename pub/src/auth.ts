import type { Env } from './env.ts'
import { type Body, HttpError, badRequest, isRecord, logError, readBody, singleField, withoutEmptyBody } from './http.ts'

export type Scope = 'create' | 'update' | 'delete' | 'media' | 'announce' | 'read' | 'deliver'

export interface TokenInfo {
  name: string
  scopes: string[]
}

/**
 * トークンを検証する唯一の場所。IndieAuth に対応するときはここだけを差し替える。
 */
export async function verifyToken(token: string, env: Env): Promise<TokenInfo | null> {
  let entries: unknown
  try {
    entries = JSON.parse(env.PUB_TOKENS ?? '[]')
  } catch {
    // 例外のメッセージには Secret の一部が含まれ得るため、ログに出さない
    logError('auth.config', 'PUB_TOKENS が正しい JSON ではありません')
    return null
  }
  if (!Array.isArray(entries)) return null

  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  let matched: TokenInfo | null = null
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || !Array.isArray(entry.scopes)) continue
    const expected = typeof entry.sha256 === 'string' ? hexToBytes(entry.sha256) : null
    // 長さの異なる値を渡すと timingSafeEqual は例外を投げる
    if (!expected || expected.byteLength !== digest.byteLength) continue
    if (crypto.subtle.timingSafeEqual(digest, expected)) {
      matched = { name: entry.name, scopes: entry.scopes.filter((s): s is string => typeof s === 'string') }
    }
  }
  return matched
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) return null
  return Uint8Array.from(hex.match(/../g)!, (byte) => Number.parseInt(byte, 16))
}

function headerToken(request: Request): string | undefined {
  const header = request.headers.get('Authorization')
  if (header === null) return undefined
  const match = /^Bearer +(\S+)$/i.exec(header.trim())
  if (!match) throw unauthorized('Authorization ヘッダーは Bearer 形式で指定してください')
  return match[1]
}

function unauthorized(description: string): HttpError {
  return new HttpError(401, 'unauthorized', description, { 'WWW-Authenticate': 'Bearer' })
}

async function verifyOrThrow(token: string, env: Env): Promise<TokenInfo> {
  const info = await verifyToken(token, env)
  if (!info) throw new HttpError(403, 'forbidden', 'トークンが無効です')
  return info
}

export function requireScope(token: TokenInfo, scope: Scope): void {
  if (!token.scopes.includes(scope)) {
    throw new HttpError(401, 'insufficient_scope', `このトークンには ${scope} の権限がありません`, {
      'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${scope}"`,
    })
  }
}

/** ボディのない要求を認証する。クエリ文字列のトークンはログに残るため受け付けない */
export async function authenticate(request: Request, env: Env): Promise<TokenInfo> {
  const token = headerToken(request)
  if (!token) throw unauthorized('アクセストークンが必要です')
  return verifyOrThrow(token, env)
}

/** ボディを読み、ヘッダーかボディのトークンで認証する */
export async function authenticateBody(request: Request, env: Env): Promise<{ token: TokenInfo; body: Body }> {
  const fromHeader = headerToken(request)
  // ヘッダーで判断できるなら、大きなボディを読む前に拒否する
  const verified = fromHeader ? await verifyOrThrow(fromHeader, env) : undefined
  const body = await readBody(request)
  const fromBody = singleField(body, 'access_token')
  if (verified && fromBody) throw badRequest('アクセストークンはヘッダーとボディの一方だけで指定してください')
  if (verified) return { token: verified, body }
  if (!fromBody) throw unauthorized('アクセストークンが必要です')
  return { token: await verifyOrThrow(fromBody, env), body }
}

/** ボディが任意の POST を認証する。空のボディなら Content-Type が何であっても受け付ける */
export async function authenticateOptionalBody(request: Request, env: Env): Promise<TokenInfo> {
  const withBody = await withoutEmptyBody(request)
  return withBody ? (await authenticateBody(withBody, env)).token : authenticate(request, env)
}
