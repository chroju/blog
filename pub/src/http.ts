/** そのまま JSON のエラー応答になる例外 */
export class HttpError extends Error {
  readonly status: number
  readonly error: string
  readonly headers: Record<string, string>
  constructor(status: number, error: string, description: string, headers: Record<string, string> = {}) {
    super(description)
    this.status = status
    this.error = error
    this.headers = headers
  }
}

export function badRequest(description: string): HttpError {
  return new HttpError(400, 'invalid_request', description)
}

export function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(value, {
    status,
    // 認証が必要な API の応答なので、中間のキャッシュに残さない
    headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
  })
}

export function errorResponse(error: unknown): Response {
  if (error instanceof HttpError) {
    return json({ error: error.error, error_description: error.message }, error.status, error.headers)
  }
  logError('unhandled', error)
  return json({ error: 'server_error', error_description: '内部エラーが発生しました' }, 500)
}

/** 構造化ログ。リクエストの内容や認証情報は渡さないこと */
export function logError(event: string, error: unknown, fields: Record<string, unknown> = {}): void {
  console.error(
    JSON.stringify({ event, ...fields, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) })
  )
}

const MAX_TEXT_BODY = 1_000_000
/** Workers のメモリ上限（128 MB）に対し、複製が生じても収まる大きさ */
const MAX_MULTIPART_BODY = 40_000_000

export type FormValue = string | File
export type Body =
  | { kind: 'json'; value: Record<string, unknown> }
  | { kind: 'form'; fields: Map<string, FormValue[]> }

/** 本文が空なら null を、そうでなければ読み直せる要求を返す */
export async function withoutEmptyBody(request: Request): Promise<Request | null> {
  if (Number(request.headers.get('Content-Length')) > MAX_TEXT_BODY) return request
  const reader = request.body?.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  for (let read = await reader?.read(); read && !read.done; read = await reader?.read()) {
    chunks.push(read.value as Uint8Array<ArrayBuffer>)
    size += read.value.byteLength
    if (size > MAX_TEXT_BODY) throw new HttpError(413, 'invalid_request', `リクエストが大きすぎます（上限 ${MAX_TEXT_BODY} バイト）`)
  }
  return size === 0 ? null : new Request(request.url, { method: request.method, headers: request.headers, body: new Blob(chunks) })
}

/** form、multipart、JSON を読む。`name[]` と `name[0]` は `name` と同じ項目として扱う */
export async function readBody(request: Request): Promise<Body> {
  const contentType = request.headers.get('Content-Type') ?? ''
  const mime = contentType.split(';')[0]!.trim().toLowerCase()
  const max = mime === 'multipart/form-data' ? MAX_MULTIPART_BODY : MAX_TEXT_BODY
  const tooLarge = () => new HttpError(413, 'invalid_request', `リクエストが大きすぎます（上限 ${max} バイト）`)

  if (Number(request.headers.get('Content-Length')) > max) throw tooLarge()

  // Content-Length がない場合にも上限を効かせる
  let size = 0
  let exceeded = false
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      size += chunk.byteLength
      if (size > max) {
        exceeded = true
        controller.error(new Error('body too large'))
      } else {
        controller.enqueue(chunk)
      }
    },
  })
  const body = new Response(request.body?.pipeThrough(limiter) ?? '', { headers: { 'Content-Type': contentType } })

  try {
    if (mime === 'application/json') {
      const value: unknown = await body.json()
      if (!isRecord(value)) throw badRequest('JSON オブジェクトを指定してください')
      return { kind: 'json', value }
    }
    if (mime === 'application/x-www-form-urlencoded' || mime === 'multipart/form-data') {
      const fields = new Map<string, FormValue[]>()
      for (const [rawKey, value] of await body.formData()) {
        const key = rawKey.replace(/\[\d*\]$/, '')
        const values = fields.get(key)
        if (values) values.push(value)
        else fields.set(key, [value])
      }
      return { kind: 'form', fields }
    }
  } catch (error) {
    if (exceeded) throw tooLarge()
    if (error instanceof HttpError) throw error
    throw badRequest('リクエストボディを解釈できません')
  }
  throw badRequest('Content-Type は application/json、application/x-www-form-urlencoded、multipart/form-data のいずれかにしてください')
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 文字列の項目を配列で取り出す。JSON では単独の文字列と配列のどちらも受け付ける */
export function stringField(body: Body, key: string): string[] {
  const raw = body.kind === 'form' ? body.fields.get(key) : Object.hasOwn(body.value, key) ? body.value[key] : undefined
  if (raw === undefined || raw === null) return []
  const values: unknown[] = Array.isArray(raw) ? raw : [raw]
  return values.map((value) => {
    if (typeof value !== 'string') throw badRequest(`${key} は文字列で指定してください`)
    return value
  })
}

export function singleField(body: Body, key: string): string | undefined {
  const values = stringField(body, key).filter((value) => value.trim() !== '')
  if (values.length > 1) throw badRequest(`${key} は1つだけ指定してください`)
  return values[0]
}

/** 一覧 API の件数。範囲外は黙って丸めず、誤りとして返す */
export function parseLimit(value: string | null, fallback: number, max: number): number {
  if (value === null) return fallback
  const limit = Number(value)
  if (!Number.isInteger(limit) || limit < 1 || limit > max) throw badRequest(`limit は1から${max}の整数で指定してください`)
  return limit
}
