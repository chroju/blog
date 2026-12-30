import type { Env } from '../env.ts'
import type { Announcement, Delivery, Post } from '../types.ts'

export interface Target {
  uid: string
  name: string
}

/** 配信する内容。url は投稿のパーマリンクか、通知された記事の URL */
export type SyndicationItem =
  | { kind: 'post'; url: string; post: Post }
  | { kind: 'announcement'; url: string; announcement: Announcement }

export interface DeliveryContext {
  env: Env
  /** 確保した時点の配信行（remoteKey、attempts、uncertain、firstAttemptAt を参照する） */
  delivery: Delivery
}

export interface SyndicationAdapter {
  readonly uid: string
  readonly name: string
  /** 送信内容を確定する。結果は deliveries.payload に保存され、再試行でも同じ内容を使う */
  prepare(item: SyndicationItem, ctx: DeliveryContext): Promise<unknown>
  deliver(payload: unknown, ctx: DeliveryContext): Promise<{ id: string; url: string }>
}

export type DeliveryErrorKind = 'retryable' | 'permanent'

export class DeliveryError extends Error {
  readonly kind: DeliveryErrorKind
  /** SNS に届いたかどうか分からない */
  readonly uncertain: boolean
  /** 次に試行してよい時刻までのミリ秒 */
  readonly retryAfter: number | undefined
  constructor(kind: DeliveryErrorKind, message: string, options: { uncertain?: boolean; retryAfter?: number } = {}) {
    super(message)
    this.name = 'DeliveryError'
    this.kind = kind
    this.uncertain = options.uncertain ?? false
    this.retryAfter = options.retryAfter
  }
}

/** 認証情報が設定されている配信先 */
export function configuredTargets(env: Env): Target[] {
  const targets: Target[] = []
  if (env.BLUESKY_IDENTIFIER && env.BLUESKY_APP_PASSWORD) targets.push({ uid: 'bluesky', name: 'Bluesky' })
  if (env.PLEROMA_BASE_URL && env.PLEROMA_ACCESS_TOKEN) targets.push({ uid: 'pleroma', name: 'Pleroma' })
  return targets
}

/**
 * 期限が来た未完了の配信を処理する。ids を渡すと、その配信だけを対象にする。
 *
 * 未実装。何もしないため、配信は pending のまま残る。実装時の前提:
 * - 投稿が削除済み（posts.deleted_at）なら送信も再試行もせず canceled にする
 * - deletePost は送信中（リース有効）の行に触れない
 * - requeueDelivery は attempts だけを0に戻し、payload、remote_key、uncertain、first_attempt_at を残す
 */
export async function processDeliveries(_env: Env, _ids?: string[]): Promise<void> {}
