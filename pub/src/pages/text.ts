import { type Raw, html, raw } from '../../../src/templates/html.ts'
import { linkify } from '../delivery/compose.ts'
import { nowInJapan } from '../micropub/normalize.ts'
import { type Post, type PostType, type ReadStatus, citeOf } from '../types.ts'

export const TYPE_LABELS: Record<PostType, string> = {
  note: 'メモ',
  bookmark: 'ブックマーク',
  read: '読む',
  watch: '見る',
  listen: '聴く',
  photo: '写真',
}
const VERBS: Partial<Record<PostType, string>> = { read: '読んだ', watch: '見た', listen: '聴いた' }
const READ_VERBS: Record<ReadStatus, string> = { 'to-read': '読みたい', reading: '読書中', finished: '読んだ' }

const segmenter = new Intl.Segmenter('ja', { granularity: 'grapheme' })

/** 投稿の日時を日本時間で表す。投稿時のオフセットがまちまちでも、日付の区切りと並び順がずれない */
export function japanTime(post: Post): { iso: string; date: string; time: string } {
  const iso = nowInJapan(post.publishedAt)
  return { iso, date: iso.slice(0, 10), time: iso.slice(11, 16) }
}

/** 保存前に検証しているが、href と src に出せるのは http と https だけであることを出力側でも保証する */
export function safeUrl(url: string | undefined): string | undefined {
  return url && /^https?:\/\//i.test(url) && URL.canParse(url) ? url : undefined
}

export function withoutScheme(url: string): string {
  return url.replace(/^https?:\/\//i, '')
}

/** 1行にまとめ、書記素の途中で切らずに縮める */
export function excerpt(text: string, max: number): string {
  // 長い本文でも先頭だけを調べる
  const line = text.slice(0, max * 20).replace(/\s+/g, ' ').trim()
  const graphemes = [...segmenter.segment(line)].slice(0, max)
  const kept = graphemes.map((part) => part.segment).join('').toWellFormed()
  return kept.length < line.length || text.length > max * 20 ? `${kept}…` : kept
}

/** 投稿に付いた題。対象の題が取れていなければ、その URL を代わりに使う */
export function titleOf(post: Post): string | undefined {
  const cite = citeOf(post)?.properties
  if (!cite) return post.properties.name?.[0]
  return cite.name?.[0] || (cite.url && withoutScheme(cite.url[0]))
}

/** <title> や RSS の題に使う、必ず空でない1行 */
export function labelOf(post: Post): string {
  const content = post.properties.content?.[0].trim()
  return titleOf(post) || (content && excerpt(content, 40)) || `${TYPE_LABELS[post.type]} ${japanTime(post).date}`
}

/** 「読んだ · 著者」のような、動詞と出典 */
export function sourceOf(post: Post): string {
  const status = post.type === 'read' ? post.properties['read-status']?.[0] : undefined
  const cite = citeOf(post)?.properties
  const url = safeUrl(cite?.url?.[0])
  const source = cite?.author?.[0] || (url && new URL(url).hostname.replace(/^www\./, ''))
  return [status ? READ_VERBS[status] : VERBS[post.type], source].filter(Boolean).join(' · ')
}

/** プレーンテキストを段落に分け、URL をリンクにする */
export function paragraphs(text: string): Raw[] {
  return text
    .trim()
    .split(/\n\s*\n/)
    .map((paragraph) => raw(html`<p>${linkify(paragraph).map((part) => (part.link ? link(part.link, part.text) : lines(part.text)))}</p>`))
}

function link(url: string, text: string): Raw {
  return raw(html`<a href="${url}" rel="noopener">${text}</a>`)
}

function lines(text: string): Raw {
  return raw(html`${text}`.replaceAll('\n', '<br>'))
}

export function photosOf(post: Post): { url: string; alt: string }[] {
  return (post.properties.photo ?? []).flatMap((photo) => {
    const { value, alt } = typeof photo === 'string' ? { value: photo, alt: '' } : photo
    const url = safeUrl(value)
    return url ? [{ url, alt }] : []
  })
}
