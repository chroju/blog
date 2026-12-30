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
  /** 1回の試行全体の期限 */
  signal: AbortSignal
  /** 投稿が削除されていないことを確かめる。投稿を作成する要求の直前に必ず呼ぶこと */
  confirm(): Promise<void>
}

export interface SyndicationAdapter extends Target {
  /** 送信内容を確定する。結果は deliveries.payload に保存され、再試行でも同じ内容を使う */
  prepare(item: SyndicationItem, ctx: DeliveryContext): Promise<unknown>
  deliver(payload: unknown, ctx: DeliveryContext): Promise<{ id: string; url: string }>
}

export type DeliveryErrorKind = 'retryable' | 'permanent'

export interface DeliveryErrorOptions {
  uncertain?: boolean
  retryAfter?: number
  rotateKey?: boolean
  resolved?: boolean
}

/** message は last_error として API が返し、ログにも残る。応答の本文や認証情報を含めないこと */
export class DeliveryError extends Error {
  readonly kind: DeliveryErrorKind
  /** この試行が SNS に届いたかどうか分からない */
  readonly uncertain: boolean
  /** 次に試行してよい時刻までのミリ秒 */
  readonly retryAfter: number | undefined
  /** SNS が結果をキーに紐づけて記憶しているため、次は新しいキーで送る */
  readonly rotateKey: boolean
  /** 以前の結果不明の試行も含めて、SNS に届いていないと確認できた */
  readonly resolved: boolean
  constructor(kind: DeliveryErrorKind, message: string, options: DeliveryErrorOptions = {}) {
    super(message)
    this.name = 'DeliveryError'
    this.kind = kind
    this.uncertain = options.uncertain ?? false
    this.retryAfter = options.retryAfter
    this.rotateKey = options.rotateKey ?? false
    this.resolved = options.resolved ?? false
  }
}

/** 投稿が削除されたため、送らずに終える */
export class DeliveryCanceled extends Error {}
