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
export function japanTime({ publishedAt }: { publishedAt: number }): { iso: string; date: string; time: string } {
  const iso = nowInJapan(publishedAt)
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
  let end = 0
  let count = 0
  // 区切りの計算は重いため、必要な数だけ進める
  for (const part of segmenter.segment(line)) {
    if (count++ === max) break
    end = part.index + part.segment.length
  }
  const kept = line.slice(0, end).toWellFormed()
  return kept.length < line.length || text.length > max * 20 ? `${kept}…` : kept
}

/** linkify() が URL とみなす文字 */
const URL_CHAR = /[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]/

/**
 * 一覧と RSS で表示する量を抑える。Workers の CPU 時間の上限に収めるため、段落やリンクに分ける前に切る。
 * 書記素と URL の途中では切らず、切ったときは truncated を true にする。
 */
export function truncate(text: string, max: number): { text: string; truncated: boolean } {
  const whole = text.trim()
  if (whole.length <= max) return { text: whole, truncated: false }
  const near = Math.max(0, max - 100)
  let end = near + (segmenter.segment(whole.slice(near, max + 100)).containing(max - near)?.index ?? 0)
  if (URL_CHAR.test(whole[end]!)) {
    let start = end
    while (start > 0 && URL_CHAR.test(whole[start - 1]!)) start--
    const url = whole.slice(start, end + 'https://'.length).search(/https?:\/\//i)
    if (url !== -1 && start + url < end) end = start + url
  }
  return { text: `${whole.slice(0, end).trimEnd().toWellFormed()}…`, truncated: true }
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

/** 対象のページのホスト名 */
export function targetHost(post: Post): string | undefined {
  const url = safeUrl(citeOf(post)?.properties.url?.[0])
  return url && new URL(url).hostname
}

/** 動詞と、出典（著者かホスト名） */
export function sourceParts(post: Post): { verb: string | undefined; from: string | undefined } {
  const status = post.type === 'read' ? post.properties['read-status']?.[0] : undefined
  return {
    verb: status ? READ_VERBS[status] : VERBS[post.type],
    from: citeOf(post)?.properties.author?.[0] || targetHost(post)?.replace(/^www\./, ''),
  }
}

/** 「読んだ · 著者」のような1行 */
export function sourceOf(post: Post): string {
  const { verb, from } = sourceParts(post)
  return [verb, from].filter(Boolean).join(' · ')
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
