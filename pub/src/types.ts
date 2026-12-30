export const POST_TYPES = ['note', 'bookmark', 'read', 'watch', 'listen', 'photo'] as const
export type PostType = (typeof POST_TYPES)[number]

export function isPostType(value: string): value is PostType {
  return (POST_TYPES as readonly string[]).includes(value)
}

/** 判定の優先順。複数あれば先のものを投稿の種別とする */
export const CITE_PROPERTIES = ['read-of', 'watch-of', 'listen-of', 'bookmark-of'] as const
export type CiteProperty = (typeof CITE_PROPERTIES)[number]

export const READ_STATUSES = ['to-read', 'reading', 'finished'] as const
export type ReadStatus = (typeof READ_STATUSES)[number]

/** 対象の作品やページ。name と url の少なくとも一方を持つ */
export interface HCite {
  type: ['h-cite']
  properties: {
    name?: [string]
    url?: [string]
    author?: [string]
  }
}

export interface Photo {
  value: string
  alt: string
}

/**
 * 保存する mf2 の properties。入力の表記ゆれは normalize.ts で吸収し、
 * `*-of` は必ず h-cite、photo は URL 文字列か `{value, alt}` にそろえる。
 * 文字列はすべてエスケープしていないプレーンテキストなので、出力側でエスケープする。
 */
export interface PostProperties {
  content?: [string]
  name?: [string]
  published: [string]
  category?: string[]
  photo?: (string | Photo)[]
  'read-of'?: [HCite]
  'watch-of'?: [HCite]
  'listen-of'?: [HCite]
  'bookmark-of'?: [HCite]
  'read-status'?: [ReadStatus]
}

export interface Post {
  id: string
  type: PostType
  properties: PostProperties
  published: string
  publishedAt: number
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

/** 投稿と、公開しない管理用の値 */
export interface StoredPost extends Post {
  revision: string
  /** h-cite の中で指定されていないタイトルを持つプロパティ。自動で補ったか、投稿の name から付けた */
  derivedName: CiteProperty | null
}

export interface Announcement {
  id: string
  url: string
  title: string
  summary: string | null
  createdAt: number
}

export const DELIVERY_STATUSES = ['pending', 'delivering', 'succeeded', 'failed', 'canceled'] as const
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number]
export type SourceType = 'post' | 'announcement'

export interface Delivery {
  id: string
  sourceType: SourceType
  sourceId: string
  target: string
  status: DeliveryStatus
  payload: unknown
  remoteKey: string | null
  attempts: number
  nextAttemptAt: number | null
  leaseUntil: number | null
  firstAttemptAt: number | null
  uncertain: boolean
  lastError: string | null
  remoteId: string | null
  remoteUrl: string | null
  createdAt: number
  updatedAt: number
}

/** 種別に対応する対象（bookmark なら bookmark-of）。note と photo では undefined */
export function citeOf(post: Pick<Post, 'type' | 'properties'>): HCite | undefined {
  const property = CITE_PROPERTIES.find((p) => p === `${post.type}-of`)
  return property && post.properties[property]?.[0]
}

/** 管理用の応答で投稿を見分けるための短い題 */
export function postTitle(post: Pick<Post, 'type' | 'properties'>): string {
  const cite = citeOf(post)?.properties
  const title = cite?.name?.[0] ?? post.properties.name?.[0] ?? cite?.url?.[0] ?? post.properties.content?.[0] ?? post.type
  return title.length > 100 ? `${title.slice(0, 100).toWellFormed()}…` : title
}

export function postUrl(baseUrl: string, id: string): string {
  return `${baseUrl}/pub/${id}`
}

export function mediaUrl(baseUrl: string, id: string): string {
  return `${baseUrl}/pub/media/${id}`
}
