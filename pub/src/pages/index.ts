import { html, raw } from '../../../src/templates/html.ts'
import { getPost, listPosts } from '../db.ts'
import type { Env } from '../env.ts'
import { isTid } from '../tid.ts'
import { type Post, citeOf, isPostType, postUrl } from '../types.ts'

const PAGE_SIZE = 30

/**
 * 公開ページ（一覧、個別、RSS）と、`/pub*` のほかのパスの 404 を返す。GET だけが届く。
 * 仮実装。状態コードと絞り込みは仕様どおりだが、デザインと RSS の項目は最小限。
 */
export async function handlePublicPage(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const type = url.searchParams.get('type') ?? undefined
  const before = url.searchParams.get('before') ?? undefined

  if (url.pathname === '/pub' || url.pathname === '/pub/feed.xml') {
    if (type !== undefined && !isPostType(type)) return page('Not Found', '', 404)
    if (before !== undefined && !(isTid(before) && (await getPost(env.DB, before)))) return page('Not Found', '', 404)
    if (url.pathname === '/pub/feed.xml') {
      return feed(await listPosts(env.DB, { ...(type && { type }), limit: PAGE_SIZE }), env)
    }
    const posts = await listPosts(env.DB, { ...(type && { type }), ...(before && { before }), limit: PAGE_SIZE })
    return page('Pub', html`<ul>${posts.map((post) => raw(html`<li>${raw(entry(post, env))}</li>`))}</ul>`)
  }

  const id = url.pathname.slice('/pub/'.length)
  const post = isTid(id) ? await getPost(env.DB, id) : null
  if (!post) return page('Not Found', '', 404)
  if (post.deletedAt !== null) return page('Gone', '', 410)
  return page(label(post), entry(post, env))
}

function label(post: Post): string {
  const cite = citeOf(post)?.properties
  return cite?.name?.[0] ?? cite?.url?.[0] ?? post.properties.name?.[0] ?? post.properties.content?.[0]?.slice(0, 50) ?? post.type
}

function entry(post: Post, env: Env): string {
  return html`<a href="${postUrl(env.BASE_URL, post.id)}">${post.published}</a> ${label(post)} ${post.properties.content?.[0]}`
}

function page(title: string, body: string, status = 200): Response {
  return new Response(html`<!doctype html><html lang="ja"><meta charset="utf-8"><title>${title}</title><h1>${title}</h1>${raw(body)}</html>`, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff' },
  })
}

function feed(posts: Post[], env: Env): Response {
  const items = posts.map((post) => {
    const url = postUrl(env.BASE_URL, post.id)
    return raw(html`<item><title>${label(post)}</title><link>${url}</link><guid>${url}</guid><pubDate>${new Date(post.publishedAt).toUTCString()}</pubDate></item>`)
  })
  return new Response(
    html`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Pub</title><link>${env.BASE_URL}/pub</link><description>Pub</description>${items}</channel></rss>`,
    { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8', 'X-Content-Type-Options': 'nosniff' } }
  )
}
