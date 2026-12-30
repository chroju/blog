import { getPost, updatePost } from './db.ts'
import type { Env } from './env.ts'
import { normalizePost, toRawProperties } from './micropub/normalize.ts'
import { cleanLine } from './text.ts'
import { CITE_PROPERTIES, citeOf } from './types.ts'
import { isFetchableUrl } from './url.ts'

const MAX_REDIRECTS = 3
const TIMEOUT_MS = 5_000
const MAX_BYTES = 512 * 1024
const MAX_TITLE = 300

/** 対象が URL だけの投稿に、ページのタイトルを補う */
export async function enrichPost(env: Env, postId: string): Promise<void> {
  const post = await getPost(env.DB, postId)
  const cite = post && citeOf(post)
  const url = cite?.properties.url?.[0]
  if (!url || cite.properties.name) return
  const title = await fetchTitle(url)
  if (!title) return

  // 取得している間に利用者が更新した場合は、読み直した内容に適用する
  for (let attempt = 0; attempt < 3; attempt++) {
    const latest = await getPost(env.DB, postId)
    const target = latest && citeOf(latest)
    if (!latest || latest.deletedAt !== null || !target || target.properties.url?.[0] !== url || target.properties.name) return
    target.properties.name = [title]
    const derivedName = CITE_PROPERTIES.find((property) => latest.properties[property]?.[0] === target) ?? null
    const next = normalizePost(toRawProperties({ ...latest.properties }), latest.published)
    const { updated } = await updatePost(env.DB, latest, next, { derivedName, now: Date.now() })
    if (updated) return
  }
}

/** ページのタイトルを取得する。取得できなければ null か例外 */
export async function fetchTitle(rawUrl: string): Promise<string | null> {
  const signal = AbortSignal.timeout(TIMEOUT_MS)
  let url = new URL(rawUrl)
  for (let redirects = 0; ; redirects++) {
    // 公開された URL から内部のホストへ転送される場合があるため、転送先も毎回確かめる
    if (!isFetchableUrl(url)) throw new Error('取得できない URL です')
    const response = await fetch(url.href, {
      redirect: 'manual',
      signal,
      headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': 'Mozilla/5.0 (compatible; chroju-dev-pub)' },
    })
    const location = response.headers.get('Location')
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel()
      if (redirects >= MAX_REDIRECTS) throw new Error('転送が多すぎます')
      url = new URL(location, url)
      continue
    }
    const contentType = response.headers.get('Content-Type') ?? ''
    if (!response.ok || !/^(?:text\/html|application\/xhtml\+xml)\b/i.test(contentType)) {
      await response.body?.cancel()
      return null
    }
    return extractTitle(decodeHtml(await readHead(response), contentType))
  }
}

/** `</head>` までを読む。見つからなくても MAX_BYTES で打ち切る */
async function readHead(response: Response): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array()
  const reader = response.body.getReader()
  const buffer = new Uint8Array(MAX_BYTES)
  const latin1 = new TextDecoder('latin1')
  let length = 0
  while (length < MAX_BYTES) {
    const { done, value } = await reader.read()
    if (done) break
    const chunk = value.subarray(0, MAX_BYTES - length)
    buffer.set(chunk, length)
    // タグがチャンクの境目にまたがる場合に備え、直前の数バイトも含めて探す
    const tail = latin1.decode(buffer.subarray(Math.max(0, length - 6), length + chunk.length))
    length += chunk.length
    if (/<\/head/i.test(tail)) break
  }
  await reader.cancel().catch(() => {})
  return buffer.subarray(0, length)
}

/** Shift_JIS や EUC-JP のページもあるため、宣言された文字コードで読む */
function decodeHtml(bytes: Uint8Array, contentType: string): string {
  const prefix = new TextDecoder('latin1').decode(bytes.subarray(0, 1024))
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /<meta[^>]{0,200}charset=["']?([\w-]+)/i.exec(prefix)?.[1]
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes)
  } catch {
    return new TextDecoder().decode(bytes)
  }
}

/**
 * og:title、なければ title の中身を返す。
 * 相手のページは信用できないため、入力の長さに比例する時間で終わるよう indexOf で走査する。
 */
export function extractTitle(html: string): string | null {
  return tidy(ogTitle(html)) ?? tidy(titleElement(html))
}

function tidy(value: string | null): string | null {
  if (!value) return null
  const title = cleanLine(decodeEntities(value.slice(0, 5_000)))
  return title ? [...title].slice(0, MAX_TITLE).join('') : null
}

function ogTitle(html: string): string | null {
  const lower = html.toLowerCase()
  for (let start = lower.indexOf('<meta'); start !== -1; ) {
    const next = lower.indexOf('<meta', start + 5)
    const tag = html.slice(start + 5, Math.min(next === -1 ? html.length : next, start + 5_000))
    const attributes = parseAttributes(tag)
    if ((attributes.get('property') ?? attributes.get('name'))?.toLowerCase() === 'og:title') return attributes.get('content') ?? null
    start = next
  }
  return null
}

function titleElement(html: string): string | null {
  const start = /<title(?=[\s>])/i.exec(html)?.index
  if (start === undefined) return null
  const open = html.indexOf('>', start)
  if (open === -1) return null
  const rest = html.slice(open + 1, open + 1 + 5_000)
  const end = rest.search(/<\/title/i)
  return end === -1 ? null : rest.slice(0, end)
}

/** タグの終わりまでの属性を読む */
function parseAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>()
  const pattern = /[\s/]*(?:(>)|([^\s=>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>"']+)))?)/y
  for (let match = pattern.exec(tag); match && !match[1]; match = pattern.exec(tag)) {
    const name = match[2]!.toLowerCase()
    if (!attributes.has(name)) attributes.set(name, match[3] ?? match[4] ?? match[5] ?? '')
  }
  return attributes
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™',
  hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', middot: '·', bull: '•',
}

function decodeEntities(value: string): string {
  return value.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (entity, decimal, hex, name) => {
    if (name) return Object.hasOwn(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name]! : entity
    const code = decimal ? Number(decimal) : Number.parseInt(hex, 16)
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity
  })
}
