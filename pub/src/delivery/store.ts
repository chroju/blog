import { getDelivery } from '../db.ts'
import { newTid } from '../tid.ts'
import type { Delivery } from '../types.ts'

export const MAX_ATTEMPTS = 5
export const LEASE_MS = 5 * 60_000
const FIRST_ATTEMPT_GRACE_MS = 60_000

/** 期限が来た再試行待ちと、リースが切れたもの。?1 は現在時刻 */
const DUE = `((status = 'pending' AND next_attempt_at <= ?1) OR (status = 'delivering' AND lease_until < ?1))`
const EXPIRED = `(status = 'delivering' AND lease_until < ?1)`
const DELETED = `(source_type = 'post' AND EXISTS (SELECT 1 FROM posts WHERE posts.id = source_id AND posts.deleted_at IS NOT NULL))`

/**
 * 配信してよい行の ID と配信先を返す。その前に、次のものを片づける。
 * - 中断した試行の履歴を閉じる
 * - 削除された投稿の配信を取り消す
 * - 最後の試行が中断したものを失敗にする
 *
 * ids を渡さない場合（Cron）は、受け付けた直後のまだ試していない行を除く。最初の試行は、
 * タイトルを補い終えてから waitUntil が行う。件数は、滞っている配信先に占められないよう
 * 配信先の間で均等に分ける。
 */
export async function sweepDue(db: D1Database, options: { ids?: string[] | undefined; now: number; limit: number }): Promise<{ id: string; target: string }[]> {
  const { ids, now, limit } = options
  const only = ids ? 'id IN (SELECT value FROM json_each(?3))' : '(attempts > 0 OR updated_at <= ?3)'
  const results = await db.batch<{ id: string; target: string }>([
    db
      .prepare(
        `UPDATE delivery_attempts SET finished_at = ?1, outcome = 'interrupted'
         WHERE finished_at IS NULL AND delivery_id IN (SELECT id FROM deliveries WHERE ${EXPIRED})`
      )
      .bind(now),
    db
      .prepare(
        `UPDATE deliveries SET status = 'canceled', next_attempt_at = NULL, lease_until = NULL, updated_at = ?1,
           uncertain = CASE WHEN status = 'delivering' THEN 1 ELSE uncertain END
         WHERE ${DUE} AND ${DELETED}`
      )
      .bind(now),
    db
      .prepare(
        `UPDATE deliveries SET status = 'failed', next_attempt_at = NULL, lease_until = NULL, updated_at = ?1, uncertain = 1,
           last_error = '最後の試行が中断しました'
         WHERE ${EXPIRED} AND attempts >= ?2`
      )
      .bind(now, MAX_ATTEMPTS),
    db
      .prepare(
        `SELECT id, target FROM (
           SELECT id, target, coalesce(next_attempt_at, lease_until) AS due_at,
             row_number() OVER (PARTITION BY target ORDER BY coalesce(next_attempt_at, lease_until), id) AS turn
           FROM deliveries WHERE ${DUE} AND ${only}
         ) ORDER BY turn, due_at, id LIMIT ?2`
      )
      .bind(now, limit, ids ? JSON.stringify(ids) : now - FIRST_ATTEMPT_GRACE_MS),
  ])
  return results.at(-1)!.results
}

/** 確保した配信。leaseUntil と attempts の組が、この試行の印になる */
export interface Claim {
  delivery: Delivery
  attemptId: number
  startedAt: number
}

/** 行を確保し、履歴に試行を加える。ほかの処理が先に確保していれば null */
export async function claimDelivery(db: D1Database, id: string, now: number): Promise<Claim | null> {
  const [claimed, attempt] = await db.batch<{ id: number }>([
    db
      .prepare(
        `UPDATE deliveries SET status = 'delivering', attempts = attempts + 1, lease_until = ?2, next_attempt_at = NULL, updated_at = ?1,
           first_attempt_at = coalesce(first_attempt_at, ?1), remote_key = coalesce(remote_key, ?3),
           uncertain = CASE WHEN status = 'delivering' THEN 1 ELSE uncertain END
         WHERE id = ?4 AND attempts < ?5 AND ${DUE} AND NOT ${DELETED}`
      )
      .bind(now, now + LEASE_MS, newTid(now), id, MAX_ATTEMPTS),
    // changes() は直前の UPDATE が変えた行数。確保できなかったときは履歴を残さない
    db.prepare('INSERT INTO delivery_attempts (delivery_id, started_at) SELECT ?1, ?2 WHERE changes() > 0 RETURNING id').bind(id, now),
  ])
  const attemptId = attempt!.results[0]?.id
  if (!claimed!.meta.changes || attemptId === undefined) return null
  const delivery = await getDelivery(db, id)
  return delivery && { delivery, attemptId, startedAt: now }
}

/** 最初の試行で確定した内容を保存する。確保が失われていれば false */
export async function savePayload(db: D1Database, { delivery }: Claim, payload: unknown): Promise<boolean> {
  const row = await db
    .prepare(
      `UPDATE deliveries SET payload = ? WHERE id = ? AND payload IS NULL AND status = 'delivering' AND lease_until = ? AND attempts = ? RETURNING id`
    )
    .bind(JSON.stringify(payload), delivery.id, delivery.leaseUntil, delivery.attempts)
    .first()
  return row !== null
}

/** SNS に投稿できた事実は、確保が失われた後でも記録する */
export async function recordSuccess(db: D1Database, claim: Claim, posted: { id: string; url: string }, now: number): Promise<void> {
  await db.batch([
    db
      .prepare(
        `UPDATE deliveries SET status = 'succeeded', remote_id = ?, remote_url = ?, uncertain = 0, last_error = NULL,
           next_attempt_at = NULL, lease_until = NULL, updated_at = ?
         WHERE id = ? AND status <> 'succeeded'`
      )
      .bind(posted.id, posted.url, now, claim.delivery.id),
    finishAttempt(db, claim, 'succeeded', null, now),
  ])
}

export interface Failure {
  error: string
  /** この試行が結果不明なら uncertain、そうでなければ failed */
  outcome: 'uncertain' | 'failed'
  /** 以前の試行も含めて、SNS に届いた可能性が残っている */
  uncertain: boolean
  rotateKey: boolean
  /** null なら再試行しない */
  nextAttemptAt: number | null
}

export async function recordFailure(db: D1Database, claim: Claim, failure: Failure, now: number): Promise<void> {
  const { delivery } = claim
  const { error, outcome, uncertain, rotateKey, nextAttemptAt } = failure
  await db.batch([
    db
      .prepare(
        `UPDATE deliveries SET status = ?, next_attempt_at = ?, uncertain = ?, remote_key = coalesce(?, remote_key), last_error = ?,
           lease_until = NULL, updated_at = ?
         WHERE id = ? AND status = 'delivering' AND lease_until = ? AND attempts = ?`
      )
      .bind(
        nextAttemptAt === null ? 'failed' : 'pending',
        nextAttemptAt,
        uncertain ? 1 : 0,
        rotateKey ? newTid(now) : null,
        error,
        now,
        delivery.id,
        delivery.leaseUntil,
        delivery.attempts
      ),
    finishAttempt(db, claim, outcome, error, now),
  ])
}

function finishAttempt(db: D1Database, { attemptId }: Claim, outcome: string, error: string | null, now: number): D1PreparedStatement {
  return db.prepare('UPDATE delivery_attempts SET finished_at = ?, outcome = ?, error = ? WHERE id = ?').bind(now, outcome, error, attemptId)
}

/** 削除された投稿の配信を取り消す。以前の試行が届いていた可能性は残す */
export async function recordCanceled(db: D1Database, claim: Claim, now: number): Promise<void> {
  const { id, leaseUntil, attempts } = claim.delivery
  await db.batch([
    db
      .prepare(
        `UPDATE deliveries SET status = 'canceled', next_attempt_at = NULL, lease_until = NULL, updated_at = ?
         WHERE id = ? AND status = 'delivering' AND lease_until = ? AND attempts = ?`
      )
      .bind(now, id, leaseUntil, attempts),
    finishAttempt(db, claim, 'canceled', null, now),
  ])
}

/** remoteIds のうち、同じ配信先のほかの配信のものとして記録済みの ID */
export async function claimedRemoteIds(db: D1Database, delivery: Delivery, remoteIds: string[]): Promise<string[]> {
  if (remoteIds.length === 0) return []
  const { results } = await db
    .prepare('SELECT remote_id FROM deliveries WHERE target = ? AND id <> ? AND remote_id IN (SELECT value FROM json_each(?))')
    .bind(delivery.target, delivery.id, JSON.stringify(remoteIds))
    .all<{ remote_id: string }>()
  return results.map((row) => row.remote_id)
}

/** 同じ配信先に、見分けのつかない内容で、同じく届いたか分からない配信がほかにあるか */
export async function hasRival(db: D1Database, delivery: Delivery): Promise<boolean> {
  const comparable = (payload: string) =>
    `json_extract(${payload}, '$.status') || char(10) || (SELECT json_group_array(value ->> 'alt') FROM json_each(${payload}, '$.images'))`
  const row = await db
    .prepare(
      `SELECT 1 FROM deliveries WHERE target = ?1 AND id <> ?2 AND remote_id IS NULL AND (uncertain = 1 OR status = 'delivering')
         AND payload IS NOT NULL AND ${comparable('payload')} = ${comparable('?3')} LIMIT 1`
    )
    .bind(delivery.target, delivery.id, JSON.stringify(delivery.payload))
    .first()
  return row !== null
}

// ---- service_state ----

export async function loadState(db: D1Database, key: string): Promise<unknown> {
  const value = await db.prepare('SELECT value FROM service_state WHERE key = ?').bind(key).first<string>('value')
  return value === null ? undefined : JSON.parse(value)
}

export async function saveState(db: D1Database, key: string, value: unknown): Promise<void> {
  await db
    .prepare('INSERT INTO service_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .bind(key, JSON.stringify(value), Date.now())
    .run()
}
