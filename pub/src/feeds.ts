import { normalizeAnnouncementUrl } from './announce.ts'
import { createAnnouncement } from './db.ts'
import { configuredTargets } from './delivery/index.ts'
import { loadState, saveState } from './delivery/store.ts'
import type { Env } from './env.ts'
import { logError } from './http.ts'
import { decodeEntities } from './page.ts'
import { cleanLine } from './text.ts'

const TIMEOUT_MS = 5_000
/** 全文を載せた RSS は大きいため、先頭だけを読む */
const MAX_BYTES = 256 * 1024
const MAX_ITEMS = 20
/** 一度にこれより多く見つかったら、URL の体系の変更などを疑い、通知しない */
const MAX_NEW = 3
const MAX_KNOWN = 200
/** これより長く確認していなければ、止めていた間の記事をまとめて通知しないよう、最初の確認として扱う */
const MAX_GAP_MS = 7 * 24 * 60 * 60 * 1000
const MAX_TITLE = 1_000

interface Item {
  url: string
  title: string
  publishedAt: number
}

interface FeedState {
  etag: string | null
  /** 確認済みの記事の URL。新しい順 */
  known: string[]
  /** 確認した範囲で最も古い記事の日時。記事の削除で範囲に入ってきた、これ以前の記事は通知しない */
  oldest: number
  checkedAt: number
}

/** 自分のブログの RSS を確認し、新しい記事を更新通知として登録する。配信は行わず、配信の ID を返す */
export async function checkFeeds(env: Env): Promise<string[]> {
  const available = configuredTargets(env).map(({ uid }) => uid)
  const targets = (env.ANNOUNCE_TARGETS as readonly string[]).filter((target) => available.includes(target))
  // 配信先がないまま確認済みにすると、後から通知できなくなる
  if (targets.length === 0) return []
  const ids = await Promise.all(
    env.ANNOUNCE_FEEDS.map(async (feed) => {
      try {
        return await checkFeed(env, feed, targets)
      } catch (error) {
        logError('feed.failed', error, { feed })
        return []
      }
    })
  )
  return ids.flat()
}

async function checkFeed(env: Env, feed: string, targets: string[]): Promise<string[]> {
  const key = `feed:${feed}`
  const now = Date.now()
  const state = (await loadState(env.DB, key)) as FeedState | undefined
  const response = await fetch(feed, {
    // 配信と合わせて外部への要求の上限に収まるよう、転送はたどらない
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; chroju-dev-pub)', ...(state?.etag && { 'If-None-Match': state.etag }) },
  })
  if (response.status !== 200) {
    await response.body?.cancel()
    if (response.status === 304 && state) {
      await saveState(env.DB, key, { ...state, checkedAt: now })
      return []
    }
    throw new Error(`RSS を取得できませんでした（${response.status}）`)
  }

  const items = parseItems(await readStart(response)).map((item) => toItem(env, item))
  // 空のまま記録すると、次に読めたときに過去の記事がすべて新しく見える
  if (items.length === 0) throw new Error('RSS に記事がありません')

  const known = new Set(state?.known)
  const found = state && now - state.checkedAt <= MAX_GAP_MS ? items.filter(({ url, publishedAt }) => !known.has(url) && publishedAt > state.oldest) : []
  const deliveryIds: string[] = []
  if (found.length > MAX_NEW) {
    logError('feed.too_many_items', '新しい記事が多すぎるため通知しません', { feed, urls: found.map(({ url }) => url) })
  } else {
    // 途中で失敗しても、登録済みの URL は次の回に重複して登録されない
    for (const { url, title } of found.reverse()) {
      deliveryIds.push(...(await createAnnouncement(env.DB, { url, title }, { targets, now })).deliveryIds)
    }
  }

  const next: FeedState = {
    etag: response.headers.get('ETag'),
    known: [...new Set([...items.map(({ url }) => url), ...known])].slice(0, MAX_KNOWN),
    oldest: Math.max(state?.oldest ?? 0, Math.min(...items.map(({ publishedAt }) => publishedAt))),
    checkedAt: now,
  }
  await saveState(env.DB, key, next)
  return deliveryIds
}

function toItem(env: Env, { title, link, pubDate }: RawItem): Item {
  const publishedAt = Date.parse(pubDate ?? '')
  if (!link || Number.isNaN(publishedAt)) throw new Error('RSS の記事に link か pubDate がありません')
  const url = normalizeAnnouncementUrl(link, env)
  return { url, title: cleanLine(title ?? '').slice(0, MAX_TITLE).toWellFormed() || url, publishedAt }
}

async function readStart(response: Response): Promise<string> {
  const decoder = new TextDecoder()
  let text = ''
  let length = 0
  for await (const chunk of response.body ?? []) {
    text += decoder.decode(chunk, { stream: true })
    length += chunk.length
    if (length >= MAX_BYTES) break
  }
  return text
}

type RawItem = Partial<Record<'title' | 'link' | 'pubDate', string>>

/**
 * RSS 2.0 の先頭の記事を読む。途中で切れた記事は含めない。
 * 本文の HTML に現れるタグを要素と取り違えないよう、CDATA は読み飛ばす。
 */
export function parseItems(xml: string): RawItem[] {
  const items: RawItem[] = []
  let item: RawItem | undefined
  let field: keyof RawItem | undefined
  let text = ''
  for (let at = 0; items.length < MAX_ITEMS; ) {
    const open = xml.indexOf('<', at)
    if (open === -1) break
    if (field) text += decodeEntities(xml.slice(at, open))
    if (xml.startsWith('<![CDATA[', open)) {
      const end = xml.indexOf(']]>', open)
      if (end === -1) break
      if (field) text += xml.slice(open + 9, end)
      at = end + 3
      continue
    }
    const comment = xml.startsWith('<!--', open)
    const end = xml.indexOf(comment ? '-->' : '>', open)
    if (end === -1) break
    at = end + (comment ? 3 : 1)
    const name = comment ? '' : /^\/?[^\s/>]*/.exec(xml.slice(open + 1, Math.min(end, open + 100)))![0]
    if (name === 'item') {
      item = {}
    } else if (name === '/item' && item) {
      items.push(item)
      item = undefined
    } else if (item && (name === 'title' || name === 'link' || name === 'pubDate')) {
      field = name
      text = ''
    } else if (item && field && name === `/${field}`) {
      item[field] ??= text.trim()
      field = undefined
    }
  }
  return items
}
