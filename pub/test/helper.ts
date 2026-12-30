import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, before } from 'node:test'
import { createTestHarness } from 'wrangler'
import type { Env } from '../src/env.ts'

// ローカルの実行環境が、開発用の情報の取得や利用統計の送信で外部へ接続しないようにする
process.env.CLOUDFLARE_CF_FETCH_ENABLED = 'false'
process.env.WRANGLER_SEND_METRICS = 'false'

const ALL_SCOPES = ['create', 'update', 'delete', 'media', 'announce', 'read', 'deliver']
export const TOKEN = 'full-access-token'
export const CREATE_ONLY = 'create-only-token'
export const NO_SCOPE = 'no-scope-token'

function tokenEntry(name: string, token: string, scopes: string[]) {
  return { name, sha256: createHash('sha256').update(token).digest('hex'), scopes }
}

export interface OutboundInit {
  method: string
  headers: Headers
  redirect: string | undefined
  /** 本文を読む。読まなければ、相手が受け取らなかったのと同じになる */
  body(): Promise<Buffer<ArrayBuffer>>
}
type Outbound = (url: string, init: OutboundInit) => Response | Promise<Response>

/**
 * Worker が外へ送る要求はテストプロセスの globalThis.fetch を通る。
 * ここを差し替え、テストから実際のネットワークへ出られないようにする。
 */
export function mockNetwork() {
  const requests: string[] = []
  let handler: Outbound = () => new Response('not mocked', { status: 599 })
  const original = globalThis.fetch
  before(() => {
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      requests.push(url)
      return handler(url, {
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers as Headers),
        redirect: init?.redirect,
        body: async () => Buffer.from(await new Response(init?.body).arrayBuffer()),
      })
    }
  })
  after(() => {
    globalThis.fetch = original
  })
  return {
    requests,
    respond(next: Outbound) {
      requests.length = 0
      handler = next
    },
  }
}

/** pauseDelivery を指定すると、配信処理が行を確保できなくなり、配信行は pending のまま残る */
export function startPub(options: { secrets?: Record<string, string>; pauseDelivery?: boolean } = {}) {
  const server = createTestHarness({
    root: new URL('..', import.meta.url).pathname,
    workers: [
      {
        configPath: 'wrangler.jsonc',
        secrets: {
          PUB_TOKENS: JSON.stringify([
            tokenEntry('full', TOKEN, ALL_SCOPES),
            tokenEntry('create', CREATE_ONLY, ['create']),
            tokenEntry('none', NO_SCOPE, []),
          ]),
          BLUESKY_IDENTIFIER: 'example.test',
          BLUESKY_APP_PASSWORD: 'dummy',
          PLEROMA_BASE_URL: 'https://pleroma.example',
          PLEROMA_ACCESS_TOKEN: 'dummy',
          ...options.secrets,
        },
      },
    ],
  })
  const worker = server.getWorker<Env>()
  let env: Env

  before(async () => {
    await server.listen()
    await worker.applyD1Migrations('DB')
    env = await worker.getEnv()
    if (options.pauseDelivery) {
      await env.DB.prepare(
        `CREATE TRIGGER pause_delivery BEFORE UPDATE ON deliveries WHEN NEW.status = 'delivering' AND NEW.attempts > OLD.attempts BEGIN SELECT RAISE(IGNORE); END`
      ).run()
    }
  })
  after(() => server.close())

  // undici と Workers の Response は型だけが異なる
  const request = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    let body = init.body
    if (body instanceof FormData) {
      // wrangler は別の undici を使い、Node.js 本体の FormData を認識しないため、先に直列化する
      const encoded = new Response(body)
      headers.set('Content-Type', encoded.headers.get('Content-Type')!)
      body = await encoded.arrayBuffer()
    }
    const options = { redirect: 'manual', ...init, body, headers: Object.fromEntries(headers) }
    return (await worker.fetch(path, options as never)) as unknown as Response
  }
  const authed = (path: string, init: RequestInit = {}, token = TOKEN) =>
    request(path, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) } })
  const postJson = (path: string, body: unknown, headers: Record<string, string> = {}, token = TOKEN) =>
    authed(path, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers } }, token)

  const api = {
    server,
    worker,
    get db() {
      return env.DB
    },
    get bucket() {
      return env.MEDIA
    },
    request,
    authed,
    postJson,
    create: (properties: Record<string, unknown[]>, headers: Record<string, string> = {}) =>
      postJson('/pub/micropub', { type: ['h-entry'], properties }, headers),
    /** 投稿して URL を返す */
    async created(properties: Record<string, unknown[]>, headers: Record<string, string> = {}): Promise<string> {
      return location(await api.create(properties, headers))
    },
    async source(url: string): Promise<Record<string, any[]>> {
      const response = await authed(`/pub/micropub?q=source&url=${encodeURIComponent(url)}`)
      const body = (await response.json()) as { properties: Record<string, any[]> }
      assert.equal(response.status, 200, JSON.stringify(body))
      return body.properties
    },
    async typeOf(url: string): Promise<string | null> {
      return env.DB.prepare('SELECT type FROM posts WHERE id = ?').bind(idOf(url)).first('type')
    },
    async deliveriesOf(url: string): Promise<{ target: string; status: string }[]> {
      const { results } = await env.DB.prepare('SELECT target, status FROM deliveries WHERE source_id = ? ORDER BY target')
        .bind(idOf(url))
        .all<{ target: string; status: string }>()
      return results.map(({ target, status }) => ({ target, status }))
    },
    async count(table: string): Promise<number> {
      return (await env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>('n')) ?? 0
    },
  }
  return api
}

export async function location(response: Response): Promise<string> {
  assert.equal(response.status, 201, response.status === 201 ? '' : await response.text())
  const url = response.headers.get('Location')
  assert.match(url ?? '', /^https:\/\/chroju\.dev\/pub\//)
  return url!
}

export function idOf(url: string): string {
  return url.split('/').at(-1)!
}

export async function assertError(response: Response, status: number, error = 'invalid_request'): Promise<void> {
  const body = (await response.json()) as { error: string; error_description: string }
  assert.deepEqual([response.status, body.error], [status, error], body.error_description)
  assert.ok(body.error_description)
}

/** 応答後の処理（waitUntil）が終わるのを待つ */
export async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = await read()
    if (done(value)) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('時間内に条件を満たしませんでした')
}
