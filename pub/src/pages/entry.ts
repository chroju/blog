import { type Raw, html, raw } from '../../../src/templates/html.ts'
import { site } from '../../../src/config.ts'
import { type MediaRecord, getMedia, listDeliveriesBySource } from '../db.ts'
import type { Env } from '../env.ts'
import { isTid } from '../tid.ts'
import { type Announcement, type Delivery, type Post, type PostType, citeOf, mediaUrl } from '../types.ts'
import { TYPE_LABELS, japanTime, paragraphs, photosOf, safeUrl, sourceParts, targetHost, titleOf, truncate } from './text.ts'

/** 一覧に表示する本文の上限 */
export const MAX_LIST_CONTENT = 1_000

/** ロゴのパスは simple-icons（CC0） */
const ICONS: Record<string, { name: string; svg: Raw }> = {
  bluesky: {
    name: 'Bluesky',
    svg: icon('M5.202 2.857C7.954 4.922 10.913 9.11 12 11.358c1.087-2.247 4.046-6.436 6.798-8.501C20.783 1.366 24 .213 24 3.883c0 .732-.42 6.156-.667 7.037-.856 3.061-3.978 3.842-6.755 3.37 4.854.826 6.089 3.562 3.422 6.299-5.065 5.196-7.28-1.304-7.847-2.97-.104-.305-.152-.448-.153-.327 0-.121-.05.022-.153.327-.568 1.666-2.782 8.166-7.847 2.97-2.667-2.737-1.432-5.473 3.422-6.3-2.777.473-5.899-.308-6.755-3.369C.42 10.04 0 4.615 0 3.883c0-3.67 3.217-2.517 5.202-1.026'),
  },
  pleroma: {
    name: 'Pleroma',
    svg: icon('M6.36 0A1.868 1.868 0 004.49 1.868V24h5.964V0zm7.113 0v12h4.168a1.868 1.868 0 001.868-1.868V0zm0 18.036V24h4.168a1.868 1.868 0 001.868-1.868v-4.096Z'),
  },
}

/** 種別と自分のブログ記事のアイコン。24px 四方の線画 */
const MARKS: Record<PostType | 'blog', string> = {
  note: 'M4 20l1-4L16.5 4.5l3 3L8 19z',
  bookmark: 'M6 3h12v18l-6-4.5L6 21z',
  read: 'M12 6c-2-1.6-5-2-9-2v14c4 0 7 .4 9 2 2-1.6 5-2 9-2V4c-4 0-7 .4-9 2zM12 6v14',
  watch: 'M3 5h18v14H3zM10 9l5 3-5 3z',
  listen: 'M4 14v-2a8 8 0 0116 0v2M4 14h3v6H4zM17 14h3v6h-3z',
  photo: 'M3 5h18v14H3zM21 16l-5-5-8 8M7.5 9.5h.01',
  blog: 'M5 3h10l4 4v14H5zM15 3v4h4M9 12h6M9 16h6',
}

function mark(name: PostType | 'blog'): Raw {
  const label = name === 'blog' ? 'ブログ記事' : TYPE_LABELS[name]
  return raw(html`<svg class="pub-mark" viewBox="0 0 24 24" role="img" aria-label="${label}"><path d="${MARKS[name]}"/></svg>`)
}

/** 自分のブログの記事を知らせる投稿か。Pub と同じホストでは /blog/ 以下だけを記事とみなす */
function isOwnArticle(post: Post, env: Env): boolean {
  const target = post.type === 'bookmark' && safeUrl(citeOf(post)?.properties.url?.[0])
  if (!target) return false
  const { host, pathname } = new URL(target)
  return (env.ANNOUNCE_HOSTS as readonly string[]).includes(host) && (host !== new URL(env.BASE_URL).host || pathname.startsWith('/blog/'))
}

function icon(path: string): Raw {
  return raw(html`<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`)
}

/** 投稿の表示に要る、ほかのテーブルの値 */
export interface Related {
  deliveries: Map<string, Delivery[]>
  media: Map<string, MediaRecord>
}

/** 件数によらず、投稿の配信、更新通知の配信、画像を1回ずつの問い合わせで引く */
export async function loadRelated(env: Env, posts: Post[], announcements: Announcement[] = []): Promise<Related> {
  const mediaIds = posts.flatMap((post) => photosOf(post).flatMap(({ url }) => ownMediaId(env, url) ?? []))
  const [forPosts, forAnnouncements, media] = await Promise.all([
    listDeliveriesBySource(env.DB, 'post', posts.map((post) => post.id)),
    listDeliveriesBySource(env.DB, 'announcement', announcements.map(({ id }) => id)),
    getMedia(env.DB, mediaIds),
  ])
  return {
    deliveries: Map.groupBy(
      [...forPosts, ...forAnnouncements].filter((delivery) => delivery.status === 'succeeded' && safeUrl(delivery.remoteUrl ?? undefined)),
      (delivery) => delivery.sourceId
    ),
    media: new Map(media.map((record) => [record.id, record])),
  }
}

/** Pub に保存した画像なら、その ID */
export function ownMediaId(env: Env, url: string): string | undefined {
  const prefix = mediaUrl(env.BASE_URL, '')
  const id = url.startsWith(prefix) ? url.slice(prefix.length) : ''
  return isTid(id) ? id : undefined
}

/** 一覧の1件分の中身。個別ページでは見出しと日付の表し方だけが変わる */
export function entryBody(post: Post, env: Env, related: Related, single = false): Raw {
  const { iso, date, time } = japanTime(post)
  const { text: content, truncated } = truncate(post.properties.content?.[0] ?? '', single ? Infinity : MAX_LIST_CONTENT)
  const ownName = citeOf(post) && post.properties.name?.[0]
  // 題のない投稿では、本文が題を兼ねる
  const contentClass = titleOf(post) ? 'e-content' : 'p-name e-content'
  // 対象のある投稿の本文は、対象へのコメントとして見せる
  const isComment = Boolean(citeOf(post))
  const body = content && raw(html`<div class="pub-text ${isComment && 'pub-comment '}${contentClass}"${isComment && raw(' role="group" aria-label="コメント"')}>${paragraphs(content)}</div>`)
  return raw(html`${mark(isOwnArticle(post, env) ? 'blog' : post.type)}${title(post, single)}
${photos(post, env, related, single)}
${ownName && raw(html`<p class="pub-text p-name">${ownName}</p>`)}
${body}
${truncated && raw(html`<p class="pub-meta"><a href="/pub/${post.id}">続きを読む</a></p>`)}
<p class="pub-meta"><span>${source(post)}</span><span class="pub-side">${(related.deliveries.get(post.id) ?? []).map(syndication)}<a class="u-url" href="/pub/${post.id}"><time class="dt-published" datetime="${iso}">${single ? `${date} ${time}` : time}</time></a></span></p>`)
}

/** 一覧の更新通知1件分の中身。個別ページはなく、題から記事へ直接リンクする */
export function announcementBody({ id, url, title, createdAt }: Announcement, related: Related): Raw {
  const { iso, time } = japanTime({ publishedAt: createdAt })
  const { hostname } = new URL(url)
  return raw(html`${mark('blog')}<p class="pub-title"><a class="p-name u-url" href="${url}" rel="noopener">${title}</a></p>
<p class="pub-meta"><span>${favicon(hostname)}${hostname}</span><span class="pub-side">${(related.deliveries.get(id) ?? []).map(syndication)}<time class="dt-published" datetime="${iso}">${time}</time></span></p>`)
}

// 取得と形式の変換を Pub で行わずに済むよう、Google の取得サービスを使う。見つからないサイトには既定の画像が返る
function favicon(host: string): Raw {
  return raw(html`<img class="pub-favicon" src="https://www.google.com/s2/favicons?sz=32&amp;domain=${encodeURIComponent(host)}" alt="" width="16" height="16" loading="lazy" referrerpolicy="no-referrer">`)
}

/** 動詞と出典。出典がページなら、そのサイトのファビコンを付ける */
function source(post: Post): Raw {
  const { verb, from } = sourceParts(post)
  const host = targetHost(post)
  return raw(html`${verb}${verb && from && ' · '}${host && favicon(host)}${from}`)
}

function title(post: Post, single: boolean): Raw | undefined {
  const text = titleOf(post)
  if (!text) return undefined
  const tag = raw(single ? 'h1' : 'p')
  const cite = citeOf(post)?.properties
  if (!cite) return raw(html`<${tag} class="pub-title p-name">${text}</${tag}>`)
  const url = safeUrl(cite.url?.[0])
  const nameClass = cite.name && 'p-name'
  const name = url
    ? html`<a class="${nameClass} u-url" href="${url}" rel="noopener">${text}</a>`
    : html`<span class="${nameClass}">${text}</span>`
  // 著者は下の行に表示するので、ここでは対象の情報として機械可読にするだけ
  const author = cite.author && raw(html`<data class="p-author" value="${cite.author[0]}"></data>`)
  return raw(html`<${tag} class="pub-title u-${post.type}-of h-cite">${raw(name)}${author}</${tag}>`)
}

function photos(post: Post, env: Env, related: Related, single: boolean): Raw | undefined {
  const images = photosOf(post).map(({ url, alt }) => {
    const id = ownMediaId(env, url)
    if (!id) return raw(html`<img class="u-photo" src="${url}" alt="${alt}" loading="lazy" referrerpolicy="no-referrer">`)
    const media = related.media.get(id)
    const size = media && displaySize(media, single ? 576 : 270)
    return raw(html`<img class="u-photo" src="/pub/media/${id}" alt="${alt}"${size && raw(html` width="${size.width}" height="${size.height}"`)} loading="lazy">`)
  })
  return images.length ? raw(html`<div class="pub-photos">${images}</div>`) : undefined
}

/** 読み込む前から表示時と同じ領域を確保できるよう、縮めた後の大きさを求める */
function displaySize({ width, height }: MediaRecord, maxHeight: number): { width: number; height: number } {
  const scale = Math.min(1, maxHeight / height)
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

function syndication({ target, remoteUrl }: Delivery): Raw {
  const sns = ICONS[target]
  if (!sns) return raw(html`<a class="u-syndication" href="${remoteUrl}" rel="noopener">${target}</a>`)
  return raw(
    html`<a class="pub-icon u-syndication" href="${remoteUrl}" rel="noopener" aria-label="${sns.name} の投稿" title="${sns.name}">${sns.svg}</a>`
  )
}

/** 著者は画面に出さず、microformats2 を読むプログラムにだけ伝える */
export function authorCard(): Raw {
  return raw(
    html`<span class="p-author h-card" hidden><data class="p-name" value="${site.author}"></data><data class="u-url" value="${site.url}/"></data><data class="u-photo" value="${site.url}/images/profile.webp"></data></span>`
  )
}
