import { authenticateBody, requireScope } from './auth.ts'
import { runBackground } from './background.ts'
import { createAnnouncement, listDeliveriesBySource } from './db.ts'
import { configuredTargets } from './delivery/index.ts'
import { deliveryStatusJson } from './deliveries.ts'
import type { Env } from './env.ts'
import { HttpError, badRequest, json, singleField, stringField } from './http.ts'
import { parseTargets } from './targets.ts'
import { cleanLine, cleanText } from './text.ts'
import { assertNoCredentials, assertNoCredentialsInLine, normalizePublicUrl } from './url.ts'

/**
 * 記事 URL を、重複を判定できる形にそろえる。
 * 対象は自分のブログだけで、どれも https で公開し、末尾スラッシュの有無で内容が変わらない。
 */
export function normalizeAnnouncementUrl(raw: string, env: Pick<Env, 'BASE_URL' | 'ANNOUNCE_HOSTS'>): string {
  const url = new URL(normalizePublicUrl(raw, 'url'))
  url.protocol = 'https:'
  url.hash = ''
  if (!(env.ANNOUNCE_HOSTS as readonly string[]).includes(url.host)) throw badRequest('url のホストは更新通知の対象ではありません')
  // RFC 3986 で等価とされる表記の違いをなくす。.html の有無のように、サーバー次第のものは推測しない
  url.pathname =
    url.pathname
      .replace(/%[0-9a-f]{2}/gi, (encoded) => {
        const char = String.fromCharCode(Number.parseInt(encoded.slice(1), 16))
        return /[A-Za-z0-9\-._~]/.test(char) ? char : encoded.toUpperCase()
      })
      .replace(/\/{2,}/g, '/')
      .replace(/\/$/, '') || '/'

  if (url.host === new URL(env.BASE_URL).host) {
    let path: string
    try {
      path = decodeURIComponent(url.pathname)
    } catch {
      throw badRequest('url のパスが正しくありません')
    }
    if (/^\/+pub(?:\/|$)/.test(path)) throw badRequest('Pub の投稿は更新通知の対象ではありません')
  }
  // 値のない `?` を残すと別の URL とみなされる
  if (!url.search) url.search = ''
  return url.href
}

/** POST /pub/announce */
export async function handleAnnounce(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { token, body } = await authenticateBody(request, env)
  requireScope(token, 'announce')

  const rawUrl = singleField(body, 'url')
  const rawTitle = singleField(body, 'title')
  if (!rawUrl || !rawTitle) throw badRequest('url と title が必要です')
  const url = normalizeAnnouncementUrl(rawUrl, env)
  const title = cleanLine(rawTitle)
  const summary = cleanText(singleField(body, 'summary') ?? '').trim()
  if (!title) throw badRequest('title が必要です')
  assertNoCredentialsInLine(title, 'title')
  assertNoCredentials(summary, 'summary')
  if (title.length > 1_000 || summary.length > 5_000) throw badRequest('title か summary が長すぎます')

  const explicit = stringField(body, 'targets')
  const available = configuredTargets(env).map((target) => target.uid)
  const targets = explicit.length
    ? parseTargets(explicit, env, 'targets')
    : (env.ANNOUNCE_TARGETS as readonly string[]).filter((target) => available.includes(target))
  // 配信先なしで受け付けると、同じ URL を後から通知できなくなる
  if (targets.length === 0) {
    throw explicit.length ? badRequest('targets が空です') : new HttpError(503, 'temporarily_unavailable', '配信先が設定されていません')
  }

  const result = await createAnnouncement(env.DB, { url, title, ...(summary && { summary }) }, { targets, now: Date.now() })
  const deliveries = await listDeliveriesBySource(env.DB, 'announcement', [result.id])
  if (result.created) ctx.waitUntil(runBackground(env, { deliveryIds: result.deliveryIds }))
  return json({ id: result.id, url, deliveries: deliveries.map(deliveryStatusJson) }, result.created ? 202 : 200)
}
