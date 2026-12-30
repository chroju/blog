import { authenticate, authenticateOptionalBody, requireScope } from './auth.ts'
import { runBackground } from './background.ts'
import { getDelivery, listDeliveries, requeueDelivery } from './db.ts'
import type { Env } from './env.ts'
import { HttpError, badRequest, json, parseLimit } from './http.ts'
import { isTid } from './tid.ts'
import { DELIVERY_STATUSES, type Delivery, type DeliveryStatus, postUrl } from './types.ts'

function iso(time: number | null): string | null {
  return time === null ? null : new Date(time).toISOString()
}

export function deliveryStatusJson(delivery: Delivery): Record<string, unknown> {
  return { id: delivery.id, target: delivery.target, status: delivery.status, url: delivery.remoteUrl }
}

function deliveryJson(delivery: Delivery, env: Env): Record<string, unknown> {
  return {
    ...deliveryStatusJson(delivery),
    source: {
      type: delivery.sourceType,
      id: delivery.sourceId,
      ...(delivery.sourceType === 'post' && { url: postUrl(env.BASE_URL, delivery.sourceId) }),
    },
    attempts: delivery.attempts,
    uncertain: delivery.uncertain,
    last_error: delivery.lastError,
    next_attempt_at: iso(delivery.nextAttemptAt),
    created_at: iso(delivery.createdAt),
    updated_at: iso(delivery.updatedAt),
  }
}

/** GET /pub/deliveries */
export async function handleDeliveries(request: Request, env: Env): Promise<Response> {
  requireScope(await authenticate(request, env), 'read')
  const params = new URL(request.url).searchParams
  const status = params.get('status')
  if (status !== null && !(DELIVERY_STATUSES as readonly string[]).includes(status)) {
    throw badRequest(`status は ${DELIVERY_STATUSES.join('、')} のいずれかにしてください`)
  }
  const before = params.get('before')
  if (before !== null && !isTid(before)) throw badRequest('before には配信の ID を指定してください')
  const deliveries = await listDeliveries(env.DB, {
    ...(status !== null && { status: status as DeliveryStatus }),
    ...(before !== null && { before }),
    limit: parseLimit(params.get('limit'), 50, 100),
  })
  return json({ deliveries: deliveries.map((delivery) => deliveryJson(delivery, env)) })
}

/** POST /pub/deliveries/{id}/retry */
export async function handleRetry(request: Request, env: Env, ctx: ExecutionContext, id: string): Promise<Response> {
  requireScope(await authenticateOptionalBody(request, env), 'deliver')
  const requeued = await requeueDelivery(env.DB, id, Date.now())
  const delivery = await getDelivery(env.DB, id)
  if (!delivery) throw new HttpError(404, 'not_found', '配信が見つかりません')
  if (!requeued) throw new HttpError(409, 'conflict', '再試行できるのは、削除されていない投稿の失敗した配信だけです')
  ctx.waitUntil(runBackground(env, { deliveryIds: [id] }))
  return json(deliveryJson(delivery, env), 202)
}
