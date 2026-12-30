import { type Raw, html, raw } from '../../../src/templates/html.ts'
import type { Env } from '../env.ts'
import { cleanText } from '../text.ts'
import { type Post, type PostType, citeOf, postUrl } from '../types.ts'
import { labelOf, paragraphs, photosOf, safeUrl, sourceOf, titleOf, truncate } from './text.ts'
import { DESCRIPTION, feedPath, listPath, listTitle } from './meta.ts'

/** 1件に載せる本文の上限 */
export const MAX_FEED_CONTENT = 2_000

/** RSS 2.0。XML に含められない文字が1つでもあると全体が読めなくなるため、最後にまとめて除く */
export function renderFeed(posts: Post[], type: PostType | undefined, env: Env): string {
  return cleanText(html`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>${listTitle(type)}</title>
<link>${env.BASE_URL}${listPath(type)}</link>
<description>${DESCRIPTION}</description>
<language>ja</language>
<atom:link href="${env.BASE_URL}${feedPath(type)}" rel="self" type="application/rss+xml"/>
${posts.map((post) => item(post, env))}</channel>
</rss>
`)
}

function item(post: Post, env: Env): Raw {
  const url = postUrl(env.BASE_URL, post.id)
  return raw(html`<item>
<title>${labelOf(post)}</title>
<link>${url}</link>
<guid isPermaLink="true">${url}</guid>
<pubDate>${new Date(post.publishedAt).toUTCString()}</pubDate>
${post.properties.category?.map((category) => raw(html`<category>${category}</category>
`))}<description>${description(post, url)}</description>
</item>
`)
}

/** 本文、対象へのリンク、画像を並べた HTML。XML に埋め込むときに、もう一度エスケープされる */
function description(post: Post, permalink: string): string {
  const { name } = post.properties
  const { text: content, truncated } = truncate(post.properties.content?.[0] ?? '', MAX_FEED_CONTENT)
  const cite = citeOf(post)?.properties
  const url = safeUrl(cite?.url?.[0])
  const target = url ? raw(html`<a href="${url}">${titleOf(post)}</a>`) : titleOf(post)
  const source = sourceOf(post)
  return html`${cite && name && raw(html`<p>${name[0]}</p>`)}${content && paragraphs(content)}${
    truncated && raw(html`<p><a href="${permalink}">続きを読む</a></p>`)
  }${
    cite && raw(html`<p>${target}${source && `（${source}）`}</p>`)
  }${photosOf(post).map((photo) => raw(html`<p><img src="${photo.url}" alt="${photo.alt}"></p>`))}`
}
