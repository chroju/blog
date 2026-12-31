import type { Page } from '../page.ts'
import { citeOf } from '../types.ts'
import type { SyndicationItem } from './types.ts'

/** link があれば、その区間をリンクにする。表示する文字列は URL と異なることがある */
export interface Segment {
  text: string
  link?: string
}

export interface TextLimits {
  graphemes: number
  bytes: number
  /** リンクを別に指定できる SNS で、URL の表示を縮める */
  shortenLinks: boolean
}

export interface Card {
  uri: string
  title: string
  description: string
}

interface Size {
  graphemes: number
  bytes: number
}

const ELLIPSIS = '…'
const MAX_CARD_URL = 50
/** ブログの更新通知の書き出し */
const ANNOUNCEMENT_LEAD = '書きました\n\n'
const MAX_DESCRIPTION = 300
const segmenter = new Intl.Segmenter('ja', { granularity: 'grapheme' })
const encoder = new TextEncoder()

/**
 * 日本語の文中の URL は空白で区切られないことが多いため、ASCII の範囲だけを URL とみなす。
 * `https:///x` はホスト名がなく、facet に入れると Bluesky が投稿ごと拒否する。
 */
const URL_PATTERN = /https?:\/\/[A-Za-z0-9][A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]*/gi

export function linkify(text: string): Segment[] {
  const segments: Segment[] = []
  let position = 0
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = trimUrl(match[0])
    if (!URL.canParse(url)) continue
    if (match.index > position) segments.push({ text: text.slice(position, match.index) })
    segments.push({ text: url, link: url })
    position = match.index + url.length
  }
  if (position < text.length) segments.push({ text: text.slice(position) })
  return segments
}

/** 文の句読点と、対応する開き括弧のない閉じ括弧を URL から外す */
export function trimUrl(raw: string): string {
  const count = (char: string) => raw.split(char).length - 1
  let extraParens = count(')') - count('(')
  let extraBrackets = count(']') - count('[')
  let end = raw.length
  for (; end > 0; end--) {
    const last = raw[end - 1]!
    if (last === ')' && extraParens > 0) extraParens--
    else if (last === ']' && extraBrackets > 0) extraBrackets--
    else if (!/[.,;:!?'*]/.test(last)) break
  }
  return raw.slice(0, end)
}

/**
 * 投稿の文面を作る。上限を超えるときと omitted（載せられない画像がある）のときは、
 * 全体を読めるようパーマリンクを付ける。対象の URL が長くて収まらなければ、代わりにパーマリンクを使う。
 */
export function compose(item: SyndicationItem, limits: TextLimits, omitted = false): Segment[] {
  const { link } = parts(item)
  const lead: Segment[] = item.kind === 'announcement' ? [{ text: ANNOUNCEMENT_LEAD }] : []
  const rest = { ...limits, ...remaining(limits, lead) }
  for (const target of new Set([link, link && item.url])) {
    const text = [...lead, ...composeWith(item, target, rest, omitted)]
    if (fit(text, limits).complete) return text
  }
  return [{ text: item.url, link: item.url }]
}

function composeWith(item: SyndicationItem, link: string | undefined, limits: TextLimits, omitted: boolean): Segment[] {
  const { body, title } = parts(item)
  const content = linkify(body).map((segment) => shorten(segment, limits))
  const footerLink = link === undefined ? [] : [shorten({ text: link, link }, limits)]
  const footer = (heading: string | undefined): Segment[] =>
    heading ? [{ text: footerLink.length ? `${heading} ` : heading }, ...footerLink] : footerLink
  const permalink: Segment[] =
    item.url === link ? [] : [...(content.length ? [{ text: '\n' }] : []), shorten({ text: item.url, link: item.url }, limits)]
  const extra = omitted ? permalink : []

  const full = join([...content, ...extra], footer(title))
  if (fit(full, limits).complete) return full

  if (content.length === 0) return join(extra, footer(title && cut(title, remaining(limits, join(extra, [{ text: ' ' }, ...footerLink])))))
  const heading = title && cut(title, { graphemes: limits.graphemes / 3, bytes: limits.bytes / 3 })
  const ending = join([{ text: ELLIPSIS }, ...permalink], footer(heading))
  const kept = trimEnd(fit(content, remaining(limits, ending)).segments)
  return [...kept, ...ending]
}

function parts(item: SyndicationItem): { body: string; title?: string | undefined; link?: string } {
  if (item.kind === 'announcement') return { body: '', title: item.announcement.title, link: item.url }
  const { properties } = item.post
  const cite = citeOf(item.post)
  const content = properties.content?.[0].trim()
  if (!cite) return { body: content || properties.name?.[0] || '' }
  return { body: content ?? '', title: cite.properties.name?.[0], link: cite.properties.url?.[0] ?? item.url }
}

/** リンクカード。対象か更新通知の URL、なければ本文の最初の URL に付ける。page はリンク先の内容で、足りない項目を補う */
export function cardOf(item: SyndicationItem, page?: Pick<Page, 'title' | 'description'> | null): Card | undefined {
  const { body, title, link } = parts(item)
  const uri = link ?? linkify(body).find((segment) => segment.link)?.link
  if (uri === undefined) return undefined
  const summary = item.kind === 'announcement' ? item.announcement.summary : undefined
  return {
    uri,
    title: title || page?.title || displayUrl(uri),
    description: cut(summary || page?.description || '', { graphemes: MAX_DESCRIPTION, bytes: Infinity }),
  }
}

/** 空行で区切ってつなぐ */
function join(first: Segment[], second: Segment[]): Segment[] {
  return first.length && second.length ? [...first, { text: '\n\n' }, ...second] : [...first, ...second]
}

function displayUrl(url: string): string {
  const text = url.replace(/^https?:\/\//i, '')
  return text.length > MAX_CARD_URL ? text.slice(0, MAX_CARD_URL - 1) + ELLIPSIS : text
}

function shorten(segment: Segment, { shortenLinks }: TextLimits): Segment {
  return shortenLinks && segment.link ? { ...segment, text: shortUrl(segment.link) } : segment
}

/** Bluesky の公式アプリと同じ短縮表示。`chroju.dev/blog/ai_codi...` のように、スキームを省いてパスを切る */
function shortUrl(raw: string): string {
  const { host, pathname, search, hash } = new URL(raw)
  const path = (pathname === '/' ? '' : pathname) + search + hash
  return host + (path.length > 15 ? `${path.slice(0, 13)}...` : path)
}

function measure(segments: Segment[]): Size {
  const text = plainText(segments)
  return { graphemes: [...segmenter.segment(text)].length, bytes: encoder.encode(text).length }
}

function remaining(limits: Size, reserved: Segment[]): Size {
  const size = measure(reserved)
  return { graphemes: limits.graphemes - size.graphemes, bytes: limits.bytes - size.bytes }
}

function cut(text: string, limits: Size): string {
  const { segments, complete } = fit([{ text }], limits)
  if (complete) return text
  return plainText(trimEnd(fit(segments, remaining(limits, [{ text: ELLIPSIS }])).segments)) + ELLIPSIS
}

/** 収まるところまでを返す。書記素の途中では切らず、入りきらないリンクは丸ごと除く */
function fit(segments: Segment[], limits: Size): { segments: Segment[]; complete: boolean } {
  const kept: Segment[] = []
  let { graphemes, bytes } = limits
  for (const segment of segments) {
    let length = 0
    let overflow = false
    // 長い本文でも上限までしか走査しない
    for (const part of segmenter.segment(segment.text)) {
      graphemes -= 1
      bytes -= encoder.encode(part.segment).length
      overflow = graphemes < 0 || bytes < 0
      if (overflow) break
      length += part.segment.length
    }
    if (overflow) {
      if (length > 0 && segment.link === undefined) kept.push({ text: segment.text.slice(0, length) })
      return { segments: kept, complete: false }
    }
    kept.push(segment)
  }
  return { segments: kept, complete: true }
}

function trimEnd(segments: Segment[]): Segment[] {
  const last = segments.at(-1)
  if (!last || last.link !== undefined) return segments
  const text = last.text.trimEnd()
  return text ? [...segments.slice(0, -1), { text }] : trimEnd(segments.slice(0, -1))
}

export function plainText(segments: Segment[]): string {
  return segments.map((segment) => segment.text).join('')
}

export interface Facet {
  index: { byteStart: number; byteEnd: number }
  features: [{ $type: 'app.bsky.richtext.facet#link'; uri: string }]
}

/** Bluesky の facet。位置は UTF-8 のバイト数で表す */
export function linkFacets(segments: Segment[]): Facet[] {
  const facets: Facet[] = []
  let byteStart = 0
  for (const { text, link } of segments) {
    const byteEnd = byteStart + encoder.encode(text).length
    if (link !== undefined) facets.push({ index: { byteStart, byteEnd }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: link }] })
    byteStart = byteEnd
  }
  return facets
}
