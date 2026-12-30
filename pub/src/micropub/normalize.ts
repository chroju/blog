import { badRequest, isRecord } from '../http.ts'
import { cleanLine, cleanText } from '../text.ts'
import { trimUrl } from '../delivery/compose.ts'
import {
  CITE_PROPERTIES,
  type CiteProperty,
  type HCite,
  type Photo,
  type PostProperties,
  type PostType,
  READ_STATUSES,
  type ReadStatus,
} from '../types.ts'
import { assertNoCredentials, assertNoCredentialsInLine, looksLikeUrl, normalizePublicUrl } from '../url.ts'

/** mf2 の properties。値は未検証 */
export type RawProperties = Map<string, unknown[]>

export interface NormalizedPost {
  type: PostType
  properties: PostProperties
  publishedAt: number
  /** 投稿の name か、共有された文字列からタイトルを付けたプロパティ */
  derivedName: CiteProperty | null
}

const MAX_CONTENT = 50_000
const MAX_LINE = 1_000
const MAX_CATEGORIES = 100
const MAX_PHOTOS = 20

/**
 * 入力を検証し、保存する形にそろえる。保存済みの properties を渡しても結果は変わらないため、
 * 更新後の検証にも同じ関数を使う。未知のプロパティは無視する。
 */
export function normalizePost(raw: RawProperties, defaultPublished: string): NormalizedPost {
  assertPublic(raw)

  const { published, publishedAt } = parsePublished(single(raw, 'published') ?? defaultPublished)
  const properties: PostProperties = { published: [published] }

  const content = parseContent(single(raw, 'content'))
  if (content !== undefined) properties.content = [content]

  const shared = new Set<CiteProperty>()
  for (const property of CITE_PROPERTIES) {
    const value = single(raw, property)
    if (value === undefined) continue
    const split = typeof value === 'string' ? splitShared(value) : undefined
    if (split) shared.add(property)
    properties[property] = [parseCite(split ? { type: ['h-cite'], properties: { url: [split.url], name: [split.title] } } : value, property)]
  }
  const type = discoverType(raw, properties)

  const name = single(raw, 'name')
  let derivedName = [...shared].find((property) => property === `${type}-of`) ?? null
  if (name !== undefined) {
    const line = publicLine(text(name, 'name'), 'name')
    const property = type === 'note' || type === 'photo' ? null : (`${type}-of` as const)
    const cite = property && properties[property]?.[0]
    // ブックマークレットは name にページのタイトルを入れて送れば済む
    if (cite && (!cite.properties.name || derivedName)) {
      cite.properties.name = [line]
      derivedName = property
    } else if (line) properties.name = [line]
  }

  const categories = values(raw, 'category').map((value) => publicLine(text(value, 'category'), 'category'))
  if (categories.length > MAX_CATEGORIES) throw badRequest(`category は${MAX_CATEGORIES}件までです`)
  if (categories.length) properties.category = [...new Set(categories)]

  const photos = parsePhotos(raw)
  if (photos.length) properties.photo = photos

  const status = single(raw, 'read-status')
  if (status !== undefined) {
    if (!(READ_STATUSES as readonly unknown[]).includes(status)) {
      throw badRequest(`read-status は ${READ_STATUSES.join('、')} のいずれかにしてください`)
    }
    properties['read-status'] = [status as ReadStatus]
  }

  if (type === 'note' && !properties.content) throw badRequest('content が必要です')
  return { type, properties, publishedAt, derivedName }
}

function parseContent(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (isRecord(value) && 'html' in value) throw badRequest('content の html には対応していません。プレーンテキストで指定してください')
  const plain = isRecord(value) && Object.keys(value).join() === 'value' ? value.value : value
  if (isBlank(plain)) return undefined
  const content = limited(cleanText(text(plain, 'content')), 'content', MAX_CONTENT)
  assertNoCredentials(content, 'content')
  return content
}

function discoverType(raw: RawProperties, properties: PostProperties): PostType {
  if (properties['read-of']) return 'read'
  if (properties['watch-of']) return 'watch'
  if (properties['listen-of']) return 'listen'
  if (properties['bookmark-of']) return 'bookmark'
  return values(raw, 'photo').length ? 'photo' : 'note'
}

/** 下書きや非公開の指定を無視すると、意図せず公開してしまう */
function assertPublic(raw: RawProperties): void {
  if (values(raw, 'post-status').some((value) => value !== 'published')) {
    throw badRequest('post-status は published だけに対応しています')
  }
  if (values(raw, 'visibility').some((value) => value !== 'public')) {
    throw badRequest('visibility は public だけに対応しています')
  }
}

function isBlank(value: unknown): boolean {
  return value === null || (typeof value === 'string' && cleanLine(value) === '')
}

/** フォームの未入力の項目は空文字で届くため、指定なしとして扱う */
function values(raw: RawProperties, key: string): unknown[] {
  return (raw.get(key) ?? []).filter((value) => !isBlank(value))
}

function single(raw: RawProperties, key: string): unknown {
  const list = values(raw, key)
  if (list.length > 1) throw badRequest(`${key} は1つだけ指定してください`)
  return list[0]
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string') throw badRequest(`${label} は文字列で指定してください`)
  return value
}

function limited(value: string, label: string, max: number): string {
  if (value.length > max) throw badRequest(`${label} が長すぎます（上限${max}文字）`)
  return value
}

/** タイトルなど、公開する1行の文字列 */
function publicLine(value: string, label: string): string {
  const line = limited(cleanLine(value), label, MAX_LINE)
  assertNoCredentialsInLine(line, label)
  return line
}

const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:?\d{2})?$/

function parsePublished(value: unknown): { published: string; publishedAt: number } {
  const input = text(value, 'published').trim()
  const match = DATE_TIME.exec(input)
  const invalid = () => badRequest('published は 2026-01-02T15:04:05+09:00 の形で指定してください')
  if (!match) throw invalid()
  const [, year, month, day, hour, minute, second = '00', offset] = match
  // オフセットがなければ、表示の基準と同じ日本時間とみなす
  const published = offset ? input : `${input}+09:00`
  const zone = offset ? (offset === 'Z' ? 'Z' : `${offset.slice(0, 3)}:${offset.slice(-2)}`) : '+09:00'

  // Date.parse は実装によって 2月30日 などを受け入れるため、日付の存在を別に確かめる
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)))
  if (date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) throw invalid()
  const publishedAt = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}${zone}`)
  if (Number.isNaN(publishedAt)) throw invalid()
  return { published, publishedAt }
}

/** 現在時刻を日本時間のオフセット付きで表す */
export function nowInJapan(now: number): string {
  return `${new Date(now + 9 * 3_600_000).toISOString().slice(0, 19)}+09:00`
}

/**
 * Android のアプリは「題 URL」を1つの文字列で共有することが多い。http(s) の URL が1つだけなら、URL と題に分ける。
 * 分けられなければ undefined を返し、全体を URL か題として扱う。
 */
function splitShared(value: string): { url: string; title: string } | undefined {
  const line = value.trim()
  // 日本語を含む URL を途中で区切らないよう、全体が1つの URL ならそのまま使う
  if (looksLikeUrl(line) && (!/^https?:/i.test(line) || !/\s/.test(line))) return undefined
  // https://web.archive.org/web/https://... のように、URL の中にある URL は数えない
  const starts = [...line.matchAll(/(?<![/=])https?:\/\//gi)]
  if (starts.length !== 1) return undefined
  const { index } = starts[0]!
  const token = /^\S+/.exec(line.slice(index))![0]
  const url = trimUrl(token.replace(/[」』）】〉》、。]+$/, ''))
  const before = line.slice(0, index).replace(/[\s\-–—|:：(（「『【<]+$/, '')
  const after = line.slice(index + url.length).replace(/^[\s\-–—|:：)）」』】>、。]+/, '')
  return { url, title: `${before} ${after}` }
}

function parseCite(value: unknown, property: string): HCite {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return looksLikeUrl(trimmed)
      ? { type: ['h-cite'], properties: { url: [normalizePublicUrl(trimmed, property)] } }
      : { type: ['h-cite'], properties: { name: [publicLine(trimmed, property)] } }
  }
  if (!isRecord(value) || !Array.isArray(value.type) || value.type[0] !== 'h-cite' || !isRecord(value.properties)) {
    throw badRequest(`${property} は URL、文字列、h-cite のいずれかにしてください`)
  }
  const raw = toRawProperties(value.properties)
  const cite: HCite = { type: ['h-cite'], properties: {} }
  const name = single(raw, 'name')
  if (name !== undefined) cite.properties.name = [publicLine(text(name, `${property} の name`), `${property} の name`)]
  const url = single(raw, 'url')
  if (url !== undefined) cite.properties.url = [normalizePublicUrl(text(url, `${property} の url`), property)]
  const author = values(raw, 'author').map((entry) => publicLine(authorName(entry, property), `${property} の author`))
  // 共著者は1つの文字列にまとめて保存する
  if (author.length) cite.properties.author = [author.join(', ')]
  if (!cite.properties.name && !cite.properties.url) throw badRequest(`${property} の h-cite には name か url が必要です`)
  return cite
}

function authorName(value: unknown, property: string): string {
  if (isRecord(value) && isRecord(value.properties)) {
    return text(single(toRawProperties(value.properties), 'name'), `${property} の author`)
  }
  return text(value, `${property} の author`)
}

function parsePhotos(raw: RawProperties): (string | Photo)[] {
  // 代替テキストは順番で対応づけるため、空の値も位置を保つ
  const alts = raw.get('mp-photo-alt') ?? []
  const photos = (raw.get('photo') ?? []).flatMap((value, index) => {
    if (isBlank(value)) return []
    const source = isRecord(value) ? value.value : value
    const url = normalizePublicUrl(text(source, 'photo'), 'photo')
    const altValue = isRecord(value) ? (value.alt ?? '') : (alts[index] ?? '')
    const alt = limited(cleanText(text(altValue, 'photo の alt')).trim(), 'photo の alt', MAX_LINE)
    assertNoCredentialsInLine(alt, 'photo の alt')
    return [alt ? { value: url, alt } : url]
  })
  if (photos.length > MAX_PHOTOS) throw badRequest(`photo は${MAX_PHOTOS}件までです`)
  return photos
}

/** mf2 JSON の properties を読む。値は必ず配列（Micropub の仕様） */
export function toRawProperties(properties: Record<string, unknown>): RawProperties {
  return new Map(
    Object.entries(properties).map(([key, value]) => {
      if (!Array.isArray(value)) throw badRequest(`${key} の値は配列で指定してください`)
      return [key, value]
    })
  )
}
