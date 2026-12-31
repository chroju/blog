import { getAnnouncement, getPost } from '../db.ts'
import type { Env } from '../env.ts'
import { type Delivery, postUrl } from '../types.ts'
import { bluesky } from './bluesky.ts'
import { pleroma } from './pleroma.ts'
import { type Claim, MAX_ATTEMPTS, claimDelivery, recordCanceled, recordFailure, recordSuccess, savePayload, sweepDue } from './store.ts'
import { DeliveryCanceled, DeliveryError, type SyndicationAdapter, type SyndicationItem, type Target } from './types.ts'

export * from './types.ts'

/** waitUntil は応答後30秒で打ち切られる。先に行うタイトルの補完（最大5秒）と結果の記録の分を残す */
const ATTEMPT_TIMEOUT_MS = 20_000
/** 無料枠の外部への要求は1回の実行で50件まで。1件の配信は最大15件（リンクカードの取得を含む）なので、これを超えない */
const MAX_PER_RUN = 3
const MINUTE = 60_000
/** n 回目の失敗から次の試行までの間隔 */
const RETRY_DELAYS = [15 * MINUTE, 30 * MINUTE, 60 * MINUTE, 120 * MINUTE]
/** Cron も15分間隔なので、実行時刻のわずかなずれで1周期遅れないよう早める */
const CRON_MARGIN = MINUTE

/** 認証情報が設定されている配信先のアダプター */
function configuredAdapters(env: Env): SyndicationAdapter[] {
  const adapters: SyndicationAdapter[] = []
  if (env.BLUESKY_IDENTIFIER && env.BLUESKY_APP_PASSWORD) adapters.push(bluesky)
  if (env.PLEROMA_BASE_URL && env.PLEROMA_ACCESS_TOKEN) adapters.push(pleroma)
  return adapters
}

export function configuredTargets(env: Env): Target[] {
  return configuredAdapters(env).map(({ uid, name }) => ({ uid, name }))
}

/**
 * 期限が来た未完了の配信を処理する。ids を渡すと、その配信だけを対象にする。
 * 配信先が違えば並行して送り、一方の失敗や遅れが他方に影響しないようにする。処理した件数を返す。
 */
export async function processDeliveries(env: Env, ids?: string[]): Promise<number> {
  const due = await sweepDue(env.DB, { ids, now: Date.now(), limit: MAX_PER_RUN })
  const byTarget = Map.groupBy(due, ({ target }) => target)
  await Promise.all(
    [...byTarget.values()].map(async (deliveries) => {
      // 同じ配信先では、セッションの更新が競合しないよう順に送る
      for (const { id, target } of deliveries) {
        try {
          await processOne(env, id)
        } catch (error) {
          // 結果を記録できなかった行は、リースが切れた後に結果不明として再試行される
          log('delivery.interrupted', { deliveryId: id, target, error: describe(error) })
        }
      }
    })
  )
  return due.length
}

async function processOne(env: Env, id: string): Promise<void> {
  const claim = await claimDelivery(env.DB, id, Date.now())
  if (!claim) return
  let posted: { id: string; url: string }
  try {
    posted = await attempt(env, claim)
  } catch (error) {
    if (error instanceof DeliveryCanceled) await recordCanceled(env.DB, claim, Date.now())
    else await fail(env, claim, error)
    return
  }
  await succeed(env, claim, posted)
}

async function attempt(env: Env, claim: Claim): Promise<{ id: string; url: string }> {
  const { delivery } = claim
  const adapter = configuredAdapters(env).find(({ uid }) => uid === delivery.target)
  if (!adapter) throw new DeliveryError('permanent', '配信先の認証情報が設定されていません')
  const ctx = { env, delivery, signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS), confirm: () => confirm(env, delivery) }

  let { payload } = delivery
  if (payload === null) {
    const item = await loadItem(env, delivery)
    if (!item) throw new DeliveryError('permanent', '配信する内容が見つかりません')
    payload = await adapter.prepare(item, ctx)
    if (!(await savePayload(env.DB, claim, payload))) throw new DeliveryError('retryable', '送信内容を保存できませんでした')
  }
  try {
    return await adapter.deliver(payload, ctx)
  } catch (error) {
    if (error instanceof DeliveryError || error instanceof DeliveryCanceled) throw error
    // 想定外の例外では、送信の前か後かを判断できない
    throw new DeliveryError('retryable', describe(error), { uncertain: true })
  }
}

async function loadItem(env: Env, { sourceType, sourceId }: Delivery): Promise<SyndicationItem | null> {
  if (sourceType === 'announcement') {
    const announcement = await getAnnouncement(env.DB, sourceId)
    return announcement && { kind: 'announcement', url: announcement.url, announcement }
  }
  const post = await getPost(env.DB, sourceId)
  if (post && post.deletedAt !== null) throw new DeliveryCanceled()
  return post && { kind: 'post', url: postUrl(env.BASE_URL, post.id), post }
}

/** 確保してから送るまでに、画像のアップロードなどで時間が空くため、送る直前にも確かめる */
async function confirm(env: Env, delivery: Delivery): Promise<void> {
  try {
    await loadItem(env, delivery)
  } catch (error) {
    if (error instanceof DeliveryCanceled) throw error
    throw new DeliveryError('retryable', describe(error))
  }
}

async function fail(env: Env, claim: Claim, cause: unknown): Promise<void> {
  const { delivery, startedAt } = claim
  const error = cause instanceof DeliveryError ? cause : new DeliveryError('retryable', describe(cause))
  const now = Date.now()
  const delay = error.kind === 'retryable' && delivery.attempts < MAX_ATTEMPTS ? RETRY_DELAYS[delivery.attempts - 1] : undefined
  const nextAttemptAt = delay === undefined ? null : Math.max(startedAt + delay - CRON_MARGIN, now + (error.retryAfter ?? 0))
  // 送信前の失敗では、以前の試行が届いていたかどうかは分からないまま残る
  const uncertain = error.uncertain || (delivery.uncertain && !error.resolved)
  log('delivery.attempt_failed', {
    deliveryId: delivery.id,
    target: delivery.target,
    attempt: delivery.attempts,
    status: nextAttemptAt === null ? 'failed' : 'pending',
    uncertain,
    nextAttemptAt: nextAttemptAt === null ? null : new Date(nextAttemptAt).toISOString(),
    error: error.message,
  })
  await recordFailure(
    env.DB,
    claim,
    { error: error.message, outcome: error.uncertain ? 'uncertain' : 'failed', uncertain, rotateKey: error.rotateKey, nextAttemptAt },
    now
  )
}

/** 投稿できたのに記録できないと再送につながるため、記録だけを繰り返す */
async function succeed(env: Env, claim: Claim, posted: { id: string; url: string }): Promise<void> {
  for (const wait of [200, 1_000, undefined]) {
    try {
      await recordSuccess(env.DB, claim, posted, Date.now())
      return
    } catch (error) {
      if (wait === undefined) {
        log('delivery.success_not_recorded', { deliveryId: claim.delivery.id, target: claim.delivery.target, remoteUrl: posted.url })
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
}

/** 想定外の例外の文言には、応答の本文や認証情報が含まれ得るため、種類だけを残す */
function describe(error: unknown): string {
  return error instanceof DeliveryError ? error.message : `想定外のエラー（${error instanceof Error ? error.name : typeof error}）`
}

function log(event: string, fields: Record<string, unknown>): void {
  console.error(JSON.stringify({ event, ...fields }))
}
