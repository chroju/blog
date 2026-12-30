import { handleAnnounce } from './announce.ts'
import { handleDeliveries, handleRetry } from './deliveries.ts'
import { processDeliveries } from './delivery/index.ts'
import type { Env } from './env.ts'
import { HttpError, errorResponse } from './http.ts'
import { handleMediaUpload, serveMedia } from './media.ts'
import { handleMicropubPost, handleMicropubQuery } from './micropub/handler.ts'
import { handlePublicPage } from './pages/index.ts'
import { TID_PATTERN } from './tid.ts'

type Handler = (request: Request, env: Env, ctx: ExecutionContext, id: string) => Promise<Response>

/** パスごとに、対応するメソッドと処理を並べる。HEAD は GET として処理する */
const ROUTES: { pattern: RegExp; methods: { GET?: Handler; POST?: Handler } }[] = [
  { pattern: /^\/pub$/, methods: { GET: handlePublicPage } },
  { pattern: /^\/pub\/feed\.xml$/, methods: { GET: handlePublicPage } },
  { pattern: /^\/pub\/micropub$/, methods: { GET: handleMicropubQuery, POST: handleMicropubPost } },
  { pattern: /^\/pub\/media$/, methods: { POST: handleMediaUpload } },
  {
    pattern: new RegExp(`^/pub/media/(${TID_PATTERN})$`),
    methods: { GET: (request, env, _ctx, id) => serveMedia(request, env, id) },
  },
  { pattern: /^\/pub\/announce$/, methods: { POST: handleAnnounce } },
  { pattern: /^\/pub\/deliveries$/, methods: { GET: handleDeliveries } },
  { pattern: new RegExp(`^/pub/deliveries/(${TID_PATTERN})/retry$`), methods: { POST: handleRetry } },
  { pattern: new RegExp(`^/pub/${TID_PATTERN}$`), methods: { GET: handlePublicPage } },
]

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname
  if (path.startsWith('/pub') && path.endsWith('/')) {
    return new Response(null, { status: 301, headers: { Location: path.replace(/\/+$/, '') + url.search } })
  }

  const method = request.method === 'HEAD' ? 'GET' : request.method
  for (const { pattern, methods } of ROUTES) {
    const match = pattern.exec(path)
    if (!match) continue
    const handler = method === 'GET' || method === 'POST' ? methods[method] : undefined
    if (handler) return handler(request, env, ctx, match[1] ?? '')
    const allow = [methods.GET && 'GET, HEAD', methods.POST && 'POST'].filter(Boolean).join(', ')
    throw new HttpError(405, 'method_not_allowed', `このパスで使えるメソッドは ${allow} です`, { Allow: allow })
  }

  // 閲覧者が開いたページには HTML の、API のクライアントには JSON の 404 を返す
  if (method === 'GET') return handlePublicPage(request, env)
  throw new HttpError(404, 'not_found', 'ページが見つかりません')
}

export default {
  async fetch(request, env, ctx) {
    const response = await route(request, env, ctx).catch(errorResponse)
    if (request.method !== 'HEAD') return response
    await response.body?.cancel()
    return new Response(null, response)
  },

  async scheduled(_controller, env) {
    await processDeliveries(env)
  },
} satisfies ExportedHandler<Env>
