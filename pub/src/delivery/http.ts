import { isRecord } from '../http.ts'
import { DeliveryError, type DeliveryErrorOptions } from './types.ts'

const REQUEST_TIMEOUT_MS = 10_000
const MAX_RETRY_AFTER_MS = 24 * 3_600_000

export interface Reply {
  status: number
  headers: Headers
  /** JSON でなければ undefined */
  body: unknown
}

export interface SendOptions {
  /** 試行全体の期限 */
  signal: AbortSignal
  /** 投稿を作成する要求か。応答が得られなければ、届いたかどうか分からない */
  creates?: boolean
}

/** 要求を送り、本文まで読む。label は公開されるエラーに入るので、秘密を含めないこと */
export async function send(label: string, url: string, init: RequestInit, { signal, creates = false }: SendOptions): Promise<Reply> {
  if (signal.aborted) throw new DeliveryError('retryable', `${label}: 時間切れのため送信しませんでした`)
  try {
    const response = await fetch(url, {
      ...init,
      // 転送先に認証情報を渡さない
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    })
    return { status: response.status, headers: response.headers, body: parseJson(await response.text()) }
  } catch (error) {
    // 例外の文言には URL などが入り得るため、種類だけを残す
    const timeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
    throw new DeliveryError('retryable', `${label}: ${timeout ? 'タイムアウトしました' : '通信に失敗しました'}`, { uncertain: creates })
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function isOk(reply: Reply): boolean {
  return reply.status >= 200 && reply.status < 300
}

/** `ExpiredToken` のような、決まった形のエラーコードだけを取り出す。自由な文章は返さない */
export function errorCode(reply: Reply): string | undefined {
  const code = field(reply.body, 'error')
  return code !== undefined && /^[A-Z][A-Za-z]{2,39}$/.test(code) ? code : undefined
}

export function field(value: unknown, key: string): string | undefined {
  const found = isRecord(value) ? value[key] : undefined
  return typeof found === 'string' ? found : undefined
}

export function isServerFailure(reply: Reply): boolean {
  return reply.status === 408 || reply.status >= 500
}

/** 失敗の応答を例外にする。再試行で直り得るのは、混雑とサーバー側の失敗だけとみなす */
export function failure(label: string, reply: Reply, options: DeliveryErrorOptions = {}): DeliveryError {
  const code = errorCode(reply)
  const kind = reply.status === 429 || isServerFailure(reply) || options.uncertain ? 'retryable' : 'permanent'
  const retryAfter = parseRetryAfter(reply.headers.get('Retry-After'))
  return new DeliveryError(kind, `${label}: HTTP ${reply.status}${code ? ` (${code})` : ''}`, {
    ...(retryAfter !== undefined && { retryAfter }),
    ...options,
  })
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined
  const ms = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now
  return Number.isNaN(ms) ? undefined : Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS)
}

/** 期限を受け取れない処理（R2 や Images）を、試行の期限で打ち切る */
export async function withDeadline<T>(label: string, signal: AbortSignal, work: Promise<T>): Promise<T> {
  let abort: (() => void) | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new DeliveryError('retryable', `${label}: タイムアウトしました`))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort)
  })
  try {
    return await Promise.race([work, deadline])
  } finally {
    signal.removeEventListener('abort', abort!)
  }
}
