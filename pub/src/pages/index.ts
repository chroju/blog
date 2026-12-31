import { html, layout, raw } from '../../../src/templates/html.ts'
import { getAnnouncement, getPost, listAnnouncements, listPosts } from '../db.ts'
import type { Env } from '../env.ts'
import { isTid } from '../tid.ts'
import { type Announcement, type Post, type PostType, citeOf, isPostType, postUrl } from '../types.ts'
import { MAX_LIST_CONTENT, type Related, announcementBody, authorCard, entryBody, loadRelated, ownMediaId } from './entry.ts'
import { MAX_FEED_CONTENT, renderFeed } from './feed.ts'
import { DESCRIPTION, SITE_TITLE, feedPath, listPath, listTitle, pageTitle } from './meta.ts'
import { feedResponse, htmlResponse } from './response.ts'
import { STYLE } from './style.ts'
import { excerpt, japanTime, labelOf, photosOf, safeUrl, sourceOf, titleOf } from './text.ts'

const PAGE_SIZE = 50
/** 表示の上限を超えたことと、切る位置の前後が分かるよう、上限より多めに読み込む文字数 */
const LOOKAHEAD = 200

/** 公開ページ（一覧、個別、RSS）と、`/pub*` のほかのパスの 404 を返す。GET だけが届く。 */
export async function handlePublicPage(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  if (url.pathname === '/pub' || url.pathname === '/pub/feed.xml') {
    const type = url.searchParams.get('type') ?? undefined
    if (type !== undefined && !isPostType(type)) return errorPage(request, env, 404)
    if (url.pathname === '/pub/feed.xml') {
      return feedResponse(request, renderFeed(await listPosts(env.DB, { ...(type && { type }), limit: PAGE_SIZE, contentLimit: MAX_FEED_CONTENT + LOOKAHEAD }), type, env))
    }
    return listPage(request, env, type, url.searchParams.get('before') ?? undefined)
  }

  const id = url.pathname.slice('/pub/'.length)
  const post = isTid(id) ? await getPost(env.DB, id) : null
  if (!post) return errorPage(request, env, 404)
  if (post.deletedAt !== null) return errorPage(request, env, 410)
  return permalinkPage(request, env, post)
}

async function listPage(request: Request, env: Env, type: PostType | undefined, before: string | undefined): Promise<Response> {
  if (before !== undefined && !(isTid(before) && ((await getPost(env.DB, before)) ?? (await getAnnouncement(env.DB, before))))) return errorPage(request, env, 404)
  // 1件多く引いて、続きがあるかを調べる
  const range = { ...(before && { before }), limit: PAGE_SIZE + 1 }
  const [posts, announcements] = await Promise.all([
    listPosts(env.DB, { ...range, ...(type && { type }), contentLimit: MAX_LIST_CONTENT + LOOKAHEAD }),
    // 更新通知には種別がないので、絞り込んだ一覧には載せない
    type ? [] : listAnnouncements(env.DB, range),
  ])
  const found: Item[] = [
    ...posts.map((post) => ({ id: post.id, publishedAt: post.publishedAt, post })),
    ...announcements.map((announcement) => ({ id: announcement.id, publishedAt: announcement.createdAt, announcement })),
  ].sort((a, b) => b.publishedAt - a.publishedAt || (a.id < b.id ? 1 : -1))
  const items = found.slice(0, PAGE_SIZE)
  const related = await loadRelated(
    env,
    items.flatMap((item) => ('post' in item ? item.post : [])),
    items.flatMap((item) => ('announcement' in item ? item.announcement : []))
  )
  const more = found.length > PAGE_SIZE && items.at(-1)!.id

  const body = html`<div class="h-feed">
<h1 class="visually-hidden p-name">${listTitle(type)}</h1>
${authorCard()}
<p class="pub-rss"><a href="${feedPath(type)}">RSS</a></p>
${items.length ? days(items, env, related) : raw(html`<p>${before ? 'これより前の投稿はありません。' : 'まだ投稿がありません。'}</p>`)}
</div>
${(before || more) && raw(html`<p class="pub-more">${before && raw(html`<a href="${listPath(type)}">← 最新の投稿</a>`)}${more && raw(html`<a href="${listPath(type, more)}" rel="next">過去の投稿 →</a>`)}</p>`)}`

  const micropub = `${env.BASE_URL}/pub/micropub`
  const page = document(env, {
    title: listTitle(type),
    path: listPath(type, before),
    ogType: 'website',
    links: html`<link rel="micropub" href="${micropub}">
${type && raw(alternate(env, type))}`,
  }, body)
  return htmlResponse(request, page, 200, { Link: `<${micropub}>; rel="micropub"` })
}

/** 一覧の1件。日時の新しい順、同じ日時なら ID の大きい順に並べる */
type Item = { id: string; publishedAt: number } & ({ post: Post } | { announcement: Announcement })

function days(list: Item[], env: Env, related: Related) {
  return [...Map.groupBy(list, (item) => japanTime(item).date)].map(([date, items]) =>
    raw(html`<section class="pub-day"><h2>${date}</h2>
<ul class="pub-list">
${items.map((item) => raw(html`<li class="pub-entry h-entry">${'post' in item ? entryBody(item.post, env, related) : announcementBody(item.announcement, related)}</li>
`))}</ul></section>
`)
  )
}

async function permalinkPage(request: Request, env: Env, post: Post): Promise<Response> {
  const related = await loadRelated(env, [post])
  const label = labelOf(post)
  const target = safeUrl(citeOf(post)?.properties.url?.[0])
  const categories = post.properties.category ?? []
  const body = html`<article class="pub-entry pub-single h-entry">
${!titleOf(post) && raw(html`<h1 class="visually-hidden">${label}</h1>`)}
${entryBody(post, env, related, true)}
${target && raw(html`<p class="pub-target"><a href="${target}" rel="noopener">${target}</a></p>`)}
${categories.length > 0 && raw(html`<p class="pub-categories">${categories.map((category, i) => raw(html`${i > 0 && ', '}<span class="p-category">${category}</span>`))}</p>`)}
${authorCard()}
</article>
<p class="pub-more"><a href="/pub">← 投稿の一覧</a></p>`

  const content = post.properties.content?.[0].trim()
  const photo = photosOf(post).find(({ url }) => ownMediaId(env, url))
  return htmlResponse(request, document(env, {
    title: pageTitle(label),
    path: new URL(postUrl(env.BASE_URL, post.id)).pathname,
    description: content ? excerpt(content, 120) : sourceOf(post) || DESCRIPTION,
    ogType: 'article',
    ...(photo && { ogImage: photo.url }),
  }, body))
}

function errorPage(request: Request, env: Env, status: 404 | 410): Promise<Response> {
  const [title, message] = status === 410 ? ['Gone', 'この投稿は削除されました。'] : ['Not Found', 'お探しのページは見つかりませんでした。']
  const body = html`<p class="error-code" aria-hidden="true">${status}</p>
<h1 class="error-title">${title}</h1>
<p>${message}</p>
<p class="pub-more"><a href="/pub">投稿の一覧へ →</a></p>`
  return htmlResponse(request, document(env, { title: pageTitle(`${status} ${title}`), path: '/pub', ogType: 'website' }, body), status)
}

interface DocumentMeta {
  title: string
  path: string
  description?: string
  ogType: 'website' | 'article'
  ogImage?: string
  /** <head> に加える link 要素 */
  links?: string
}

function document(env: Env, { title, path, description = DESCRIPTION, ogType, ogImage, links }: DocumentMeta, body: string): string {
  return layout(
    {
      title,
      siteTitle: SITE_TITLE,
      url: `${env.BASE_URL}${path}`,
      description,
      ogImage: ogImage ?? `${env.BASE_URL}/og/site.png`,
      isBlog: false,
      extraHead: html`<meta property="og:type" content="${ogType}">
${raw(alternate(env, undefined))}
${raw(links ?? '')}
<style>${raw(STYLE)}</style>`,
    },
    body
  )
}

function alternate(env: Env, type: PostType | undefined): string {
  return html`<link rel="alternate" type="application/rss+xml" href="${env.BASE_URL}${feedPath(type)}" title="${listTitle(type)}">`
}
