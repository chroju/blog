import { processDeliveries } from './delivery/index.ts'
import { enrichPost } from './enrich.ts'
import type { Env } from './env.ts'
import { logError } from './http.ts'

/**
 * 応答を返した後の処理。タイトルを補ってから配信する。
 * 投稿は保存済みなので、失敗は記録するだけにする。残った配信は Cron が拾う。
 */
export async function runBackground(env: Env, work: { enrichPostId?: string; deliveryIds: string[] }): Promise<void> {
  if (work.enrichPostId) {
    try {
      await enrichPost(env, work.enrichPostId)
    } catch (error) {
      logError('enrich.failed', error, { postId: work.enrichPostId })
    }
  }
  if (work.deliveryIds.length > 0) {
    try {
      await processDeliveries(env, work.deliveryIds)
    } catch (error) {
      logError('delivery.failed', error, { deliveryIds: work.deliveryIds })
    }
  }
}
