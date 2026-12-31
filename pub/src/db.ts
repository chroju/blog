import { newTid } from './tid.ts'
import type {
  Announcement,
  CiteProperty,
  Delivery,
  DeliveryStatus,
  Post,
  PostProperties,
  PostType,
  SourceType,
  StoredPost,
} from './types.ts'
import type { NormalizedPost } from './micropub/normalize.ts'

/**
 * 新しい ID での保存を行う。ID が既存の行と衝突したら、別の ID でやり直す。
 * batch は1つのトランザクションなので、失敗したときは何も保存されていない。
 */
async function withNewId<T>(nextId: () => string, save: (id: string) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await save(nextId())
    } catch (error) {
      const collided = error instanceof Error && /UNIQUE constraint failed: \w+\.id\b/.test(error.message)
      if (!collided || attempt >= 5) throw error
    }
  }
}

// ---- posts ----

interface PostRow {
  id: string
  type: PostType
  properties: string
  published: string
  published_at: number
  created_at: number
  updated_at: number
  deleted_at: number | null
  revision: string
  derived_name: CiteProperty | null
}

const POST_COLUMNS = 'id, type, properties, published, published_at, created_at, updated_at, deleted_at, revision, derived_name'

function toPost(row: PostRow): StoredPost {
  return {
    id: row.id,
    type: row.type,
    properties: JSON.parse(row.properties) as PostProperties,
    published: row.published,
    publishedAt: row.published_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    revision: row.revision,
    derivedName: row.derived_name,
  }
}

/** 削除済みも返す。公開する側は deletedAt を確認すること */
export async function getPost(db: D1Database, id: string): Promise<StoredPost | null> {
  const row = await db.prepare(`SELECT ${POST_COLUMNS} FROM posts WHERE id = ?`).bind(id).first<PostRow>()
  return row && toPost(row)
}

/** 複数の投稿をまとめて引く。順序は決まっておらず、削除済みも返す */
export async function getPosts(db: D1Database, ids: string[]): Promise<Post[]> {
  const { results } = await db
    .prepare(`SELECT ${POST_COLUMNS} FROM posts WHERE id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(ids))
    .all<PostRow>()
  return results.map(toPost)
}

/**
 * 一覧で、指定した投稿か更新通知より後ろにある条件。一覧は両方を並べるので、目印はどちらの ID でもよい。
 * ID を2回バインドする。
 */
const isBefore = (publishedAt: string) =>
  `(${publishedAt}, id) < (SELECT published_at, id FROM posts WHERE id = ? UNION ALL SELECT created_at, id FROM announcements WHERE id = ?)`

export interface ListPostsOptions {
  type?: PostType
  /** この投稿か更新通知より前（一覧の順序で後ろ）のものを返す。削除済みの投稿も目印に使える */
  before?: string
  limit: number
  /** 一覧のように本文を途中までしか使わない場合の、読み込む文字数。長い本文の転送と JSON の解析を省く */
  contentLimit?: number
}

/** 公開中の投稿を新しい順に返す */
export async function listPosts(db: D1Database, { type, before, limit, contentLimit }: ListPostsOptions): Promise<Post[]> {
  const where = ['deleted_at IS NULL']
  const params: (string | number)[] = []
  let columns = POST_COLUMNS
  if (contentLimit !== undefined) {
    const content = `json_extract(properties, '$.content[0]')`
    columns = POST_COLUMNS.replace(
      'properties',
      `CASE WHEN length(${content}) > ? THEN json_set(properties, '$.content[0]', substr(${content}, 1, ?)) ELSE properties END AS properties`
    )
    params.push(contentLimit, contentLimit)
  }
  if (type) {
    where.push('type = ?')
    params.push(type)
  }
  if (before) {
    where.push(isBefore('published_at'))
    params.push(before, before)
  }
  const { results } = await db
    .prepare(`SELECT ${columns} FROM posts WHERE ${where.join(' AND ')} ORDER BY published_at DESC, id DESC LIMIT ?`)
    .bind(...params, limit)
    .all<PostRow>()
  return results.map(toPost)
}

export async function findPostIdByIdempotencyKey(db: D1Database, key: string): Promise<string | null> {
  return db.prepare('SELECT id FROM posts WHERE idempotency_key = ?').bind(key).first<string>('id')
}

/**
 * 配信行の追加。条件（`exists`）を満たす投稿か通知があるときだけ追加する。
 * 取り消した配信は、同じ配信先を指定し直すと再開する。確定済みの payload と remote_key は
 * 残すため、SNS に届いていた場合も重複しない。
 */
function insertDelivery(
  db: D1Database,
  sourceType: SourceType,
  sourceId: string,
  target: string,
  now: number,
  exists: { sql: string; params: (string | number)[] }
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO deliveries (id, source_type, source_id, target, status, next_attempt_at, created_at, updated_at)
       SELECT ?, ?, ?, ?, 'pending', ?, ?, ? WHERE EXISTS (${exists.sql})
       ON CONFLICT (source_type, source_id, target) DO UPDATE
       SET status = 'pending', attempts = 0, next_attempt_at = excluded.next_attempt_at, lease_until = NULL, updated_at = excluded.updated_at
       WHERE deliveries.status = 'canceled'
       RETURNING id`
    )
    .bind(newTid(now), sourceType, sourceId, target, now, now, now, ...exists.params)
}

function returnedIds(results: D1Result[]): string[] {
  return results.flatMap((result) => (result.results as { id: string }[]).map((row) => row.id))
}

export interface CreateResult {
  id: string
  /** false なら、同じ Idempotency-Key の投稿が既にあり、何も保存していない */
  created: boolean
  deliveryIds: string[]
}

/** 投稿と配信行を1つのトランザクションで保存する */
export async function createPost(
  db: D1Database,
  post: NormalizedPost,
  options: { targets: string[]; idempotencyKey?: string; now: number; nextId?: () => string }
): Promise<CreateResult> {
  return withNewId(options.nextId ?? (() => newTid(options.now)), (id) => createPostWithId(db, id, post, options))
}

async function createPostWithId(
  db: D1Database,
  id: string,
  post: NormalizedPost,
  { targets, idempotencyKey, now }: { targets: string[]; idempotencyKey?: string; now: number }
): Promise<CreateResult> {
  const revision = crypto.randomUUID()
  // 同じキーの要求が同時に来ても、一意制約により先着の1件だけが保存される
  const insert = db
    .prepare(
      `INSERT INTO posts (id, type, properties, published, published_at, created_at, updated_at, idempotency_key, revision, derived_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`
    )
    .bind(
      id,
      post.type,
      JSON.stringify(post.properties),
      post.properties.published[0],
      post.publishedAt,
      now,
      now,
      idempotencyKey ?? null,
      revision,
      post.derivedName
    )
  const exists = { sql: 'SELECT 1 FROM posts WHERE id = ? AND revision = ?', params: [id, revision] }
  const [inserted, ...deliveries] = await db.batch([
    insert,
    ...targets.map((target) => insertDelivery(db, 'post', id, target, now, exists)),
  ])
  if (inserted!.results.length > 0) return { id, created: true, deliveryIds: returnedIds(deliveries) }

  const existing = idempotencyKey && (await findPostIdByIdempotencyKey(db, idempotencyKey))
  if (!existing) throw new Error('投稿を保存できませんでした')
  return { id: existing, created: false, deliveryIds: [] }
}

/**
 * 読み取った時点から変わっていなければ投稿を更新する。変わっていれば updated: false を返すので、
 * 読み直してやり直すこと（タイトルの補完と利用者の更新が重なり得る）。
 */
export async function updatePost(
  db: D1Database,
  current: StoredPost,
  next: NormalizedPost,
  options: { targets?: string[]; derivedName: CiteProperty | null; now: number }
): Promise<{ updated: boolean; deliveryIds: string[] }> {
  // 時刻は同時の更新で等しくなり得る。負けた側が配信行を追加しないよう、一意な値で見分ける
  const revision = crypto.randomUUID()
  const update = db
    .prepare(
      `UPDATE posts SET type = ?, properties = ?, published = ?, published_at = ?, updated_at = ?, derived_name = ?, revision = ?
       WHERE id = ? AND revision = ? AND deleted_at IS NULL RETURNING id`
    )
    .bind(
      next.type,
      JSON.stringify(next.properties),
      next.properties.published[0],
      next.publishedAt,
      options.now,
      options.derivedName,
      revision,
      current.id,
      current.revision
    )
  const exists = {
    sql: 'SELECT 1 FROM posts WHERE id = ? AND revision = ?',
    params: [current.id, revision],
  }
  const [updated, ...deliveries] = await db.batch([
    update,
    ...(options.targets ?? []).map((target) => insertDelivery(db, 'post', current.id, target, options.now, exists)),
  ])
  return { updated: updated!.results.length > 0, deliveryIds: returnedIds(deliveries) }
}

/**
 * 論理削除し、未完了の配信を取り消す。送信中の行は結果（SNS 上の ID）を記録できるよう残すので、
 * 配信処理は再試行の前に投稿が削除されていないことを確認すること。
 */
export async function deletePost(db: D1Database, id: string, now: number): Promise<void> {
  await db.batch([
    db
      .prepare('UPDATE posts SET deleted_at = ?1, updated_at = ?1, revision = ?3 WHERE id = ?2 AND deleted_at IS NULL')
      .bind(now, id, crypto.randomUUID()),
    db
      .prepare(
        `UPDATE deliveries SET status = 'canceled', next_attempt_at = NULL, lease_until = NULL, updated_at = ?1,
           uncertain = CASE WHEN status = 'delivering' THEN 1 ELSE uncertain END
         WHERE source_type = 'post' AND source_id = ?2
           AND (status = 'pending' OR (status = 'delivering' AND lease_until < ?1))`
      )
      .bind(now, id),
  ])
}

/** 取り消した配信は再開しない。配信するには更新で mp-syndicate-to を指定する */
export async function undeletePost(db: D1Database, id: string, now: number): Promise<void> {
  await db
    .prepare('UPDATE posts SET deleted_at = NULL, updated_at = ?1, revision = ?3 WHERE id = ?2 AND deleted_at IS NOT NULL')
    .bind(now, id, crypto.randomUUID())
    .run()
}

export async function listCategories(db: D1Database): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT DISTINCT c.value AS category FROM posts, json_each(posts.properties, '$.category') AS c
       WHERE posts.deleted_at IS NULL ORDER BY category`
    )
    .all<{ category: string }>()
  return results.map((row) => row.category)
}

// ---- announcements ----

interface AnnouncementRow {
  id: string
  url: string
  title: string
  summary: string | null
  created_at: number
}

function toAnnouncement(row: AnnouncementRow): Announcement {
  return { id: row.id, url: row.url, title: row.title, summary: row.summary, createdAt: row.created_at }
}

export async function getAnnouncement(db: D1Database, id: string): Promise<Announcement | null> {
  const row = await db.prepare('SELECT * FROM announcements WHERE id = ?').bind(id).first<AnnouncementRow>()
  return row && toAnnouncement(row)
}

export async function getAnnouncements(db: D1Database, ids: string[]): Promise<Announcement[]> {
  const { results } = await db
    .prepare('SELECT * FROM announcements WHERE id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(ids))
    .all<AnnouncementRow>()
  return results.map(toAnnouncement)
}

/** 更新通知を新しい順に返す */
export async function listAnnouncements(db: D1Database, { before, limit }: { before?: string; limit: number }): Promise<Announcement[]> {
  const { results } = await db
    .prepare(`SELECT * FROM announcements ${before ? `WHERE ${isBefore('created_at')}` : ''} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .bind(...(before ? [before, before] : []), limit)
    .all<AnnouncementRow>()
  return results.map(toAnnouncement)
}

/** 通知と配信行を1つのトランザクションで保存する。同じ URL が受付済みなら何も保存しない */
export async function createAnnouncement(
  db: D1Database,
  input: { url: string; title: string; summary?: string },
  options: { targets: string[]; now: number }
): Promise<CreateResult> {
  return withNewId(() => newTid(options.now), (id) => createAnnouncementWithId(db, id, input, options))
}

async function createAnnouncementWithId(
  db: D1Database,
  id: string,
  input: { url: string; title: string; summary?: string },
  { targets, now }: { targets: string[]; now: number }
): Promise<CreateResult> {
  const exists = { sql: 'SELECT 1 FROM announcements WHERE id = ?', params: [id] }
  const [inserted, ...deliveries] = await db.batch([
    db
      .prepare(
        `INSERT INTO announcements (id, url, title, summary, created_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT (url) DO NOTHING RETURNING id`
      )
      .bind(id, input.url, input.title, input.summary ?? null, now),
    ...targets.map((target) => insertDelivery(db, 'announcement', id, target, now, exists)),
  ])
  if (inserted!.results.length > 0) return { id, created: true, deliveryIds: returnedIds(deliveries) }

  const existing = await db.prepare('SELECT id FROM announcements WHERE url = ?').bind(input.url).first<string>('id')
  if (!existing) throw new Error('更新通知を保存できませんでした')
  return { id: existing, created: false, deliveryIds: [] }
}

// ---- deliveries ----

interface DeliveryRow {
  id: string
  source_type: SourceType
  source_id: string
  target: string
  status: DeliveryStatus
  payload: string | null
  remote_key: string | null
  attempts: number
  next_attempt_at: number | null
  lease_until: number | null
  first_attempt_at: number | null
  uncertain: number
  last_error: string | null
  remote_id: string | null
  remote_url: string | null
  created_at: number
  updated_at: number
}

function toDelivery(row: DeliveryRow): Delivery {
  return {
    id: row.id,
    sourceType: row.source_type,
    sourceId: row.source_id,
    target: row.target,
    status: row.status,
    payload: row.payload === null ? null : JSON.parse(row.payload),
    remoteKey: row.remote_key,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    leaseUntil: row.lease_until,
    firstAttemptAt: row.first_attempt_at,
    uncertain: row.uncertain !== 0,
    lastError: row.last_error,
    remoteId: row.remote_id,
    remoteUrl: row.remote_url,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export async function getDelivery(db: D1Database, id: string): Promise<Delivery | null> {
  const row = await db.prepare('SELECT * FROM deliveries WHERE id = ?').bind(id).first<DeliveryRow>()
  return row && toDelivery(row)
}

export async function listDeliveries(
  db: D1Database,
  { status, before, limit }: { status?: DeliveryStatus; before?: string; limit: number }
): Promise<Delivery[]> {
  const where: string[] = []
  const params: (string | number)[] = []
  if (status) {
    where.push('status = ?')
    params.push(status)
  }
  if (before) {
    where.push('id < ?')
    params.push(before)
  }
  const { results } = await db
    .prepare(`SELECT * FROM deliveries ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
    .bind(...params, limit)
    .all<DeliveryRow>()
  return results.map(toDelivery)
}

/** 複数の投稿（または通知）の配信状態をまとめて引く */
export async function listDeliveriesBySource(db: D1Database, sourceType: SourceType, sourceIds: string[]): Promise<Delivery[]> {
  if (sourceIds.length === 0) return []
  // D1 はバインド変数が100個までなので、JSON の配列1つで渡す
  const { results } = await db
    .prepare('SELECT * FROM deliveries WHERE source_type = ? AND source_id IN (SELECT value FROM json_each(?)) ORDER BY source_id, target')
    .bind(sourceType, JSON.stringify(sourceIds))
    .all<DeliveryRow>()
  return results.map(toDelivery)
}

/**
 * 失敗した配信を再試行待ちに戻す。payload、remote_key、uncertain は残し、同じ内容を重複なく送れるようにする。
 * 元の投稿が削除されている場合と、失敗していない場合は false を返す。
 */
export async function requeueDelivery(db: D1Database, id: string, now: number): Promise<boolean> {
  const row = await db
    .prepare(
      `UPDATE deliveries SET status = 'pending', attempts = 0, next_attempt_at = ?1, lease_until = NULL, updated_at = ?1
       WHERE id = ?2 AND status = 'failed'
         AND (source_type <> 'post' OR EXISTS (SELECT 1 FROM posts WHERE posts.id = source_id AND posts.deleted_at IS NULL))
       RETURNING id`
    )
    .bind(now, id)
    .first()
  return row !== null
}

// ---- media ----

export interface MediaRecord {
  id: string
  contentType: string
  size: number
  width: number
  height: number
}

/** ID が使用済みなら何もせず false を返す */
export async function insertMedia(db: D1Database, media: MediaRecord, now: number): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO media (id, content_type, size, width, height, created_at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING id`
    )
    .bind(media.id, media.contentType, media.size, media.width, media.height, now)
    .first()
  return row !== null
}

/** 画像のどれかを使う投稿があるか。全件を走査するため、保存に失敗したときの確認にだけ使う */
export async function isMediaReferenced(db: D1Database, ids: string[]): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 FROM posts, json_each(?) AS media WHERE instr(posts.properties, media.value) > 0 LIMIT 1')
    .bind(JSON.stringify(ids))
    .first()
  return row !== null
}

export async function deleteMediaRecords(db: D1Database, ids: string[]): Promise<void> {
  await db.prepare('DELETE FROM media WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(ids)).run()
}

export async function getMedia(db: D1Database, ids: string[]): Promise<MediaRecord[]> {
  if (ids.length === 0) return []
  const { results } = await db
    .prepare('SELECT id, content_type AS contentType, size, width, height FROM media WHERE id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(ids))
    .all<MediaRecord>()
  return results
}
