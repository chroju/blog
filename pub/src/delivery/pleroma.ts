import type { Env } from '../env.ts'
import { isRecord } from '../http.ts'
import { compose, plainText } from './compose.ts'
import { type Reply, type SendOptions, failure, field, isOk, isServerFailure, send } from './http.ts'
import { type Image, loadImage, selectImages } from './photos.ts'
import { tidTime } from './store.ts'
import { type DeliveryContext, DeliveryError, type SyndicationAdapter } from './types.ts'

/** Idempotency-Key の保持は既定で6時間。余裕を見て、これを過ぎたら自分の投稿と照合する */
const KEY_TRUSTED_MS = 5 * 3_600_000
/** SNS のサーバーとの時計のずれの許容 */
const CLOCK_SKEW_MS = 60_000
const LOOKUP_PAGES = 3
const LOOKUP_LIMIT = 40
const MAX_POLLS = 5
const POLL_INTERVAL_MS = 1_000

interface Payload {
  status: string
  images: Image[]
}

export const pleroma: SyndicationAdapter = {
  uid: 'pleroma',
  name: 'Pleroma',

  async prepare(item, { env, signal }): Promise<Payload> {
    const reply = await call(env, 'instance', '/api/v1/instance', {}, { signal })
    if (!isOk(reply)) throw failure('Pleroma instance', reply)
    const { characters, attachments } = instanceLimits(reply.body)
    const { images, omitted } = await selectImages(item, env, attachments)
    const limits = { graphemes: characters, bytes: Infinity, shortenLinks: false }
    return { status: plainText(compose(item, limits, omitted)), images }
  },

  async deliver(payload, ctx) {
    const { status, images } = payload as Payload
    const { env, delivery, signal } = ctx
    if (needsLookup(ctx)) {
      const found = await findPosted(payload as Payload, ctx)
      if (found) return found
    }

    const mediaIds = await uploadImages(images, ctx)
    const reply = await call(
      env,
      'statuses',
      '/api/v1/statuses',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': delivery.remoteKey! },
        body: JSON.stringify({ status, visibility: 'public', content_type: 'text/plain', ...(mediaIds.length && { media_ids: mediaIds }) }),
      },
      { signal, creates: true }
    )
    if (isOk(reply)) {
      const posted = postedStatus(reply.body)
      if (!posted) throw new DeliveryError('retryable', 'Pleroma statuses の応答が不正です', { uncertain: true })
      return posted
    }
    throw createFailure(reply)
  },
}

/**
 * Pleroma は失敗の応答もキーに紐づけて記憶し、同じキーには同じ応答を返す。
 * 5xx と処理中（409）は投稿されたかどうか分からないのでキーを保つ。ただし記憶された 5xx が
 * 返ってきたら同じキーでは進めないため、キーを変え、次の試行で投稿の有無を照合する。
 */
function createFailure(reply: Reply): DeliveryError {
  const replayed = reply.headers.get('Idempotent-Replayed') === 'true'
  if (reply.status === 409) return failure('Pleroma statuses', reply, { uncertain: true })
  if (isServerFailure(reply)) return failure('Pleroma statuses', reply, { uncertain: true, rotateKey: replayed })
  // 記憶された拒否なら、結果不明だった最初の要求が拒否されていたと分かる
  return failure('Pleroma statuses', reply, { rotateKey: true, resolved: replayed })
}

function call(env: Env, name: string, path: string, init: RequestInit & { headers?: Record<string, string> }, options: SendOptions): Promise<Reply> {
  const headers = { ...init.headers, Authorization: `Bearer ${env.PLEROMA_ACCESS_TOKEN}` }
  return send(`Pleroma ${name}`, `${env.PLEROMA_BASE_URL!.replace(/\/+$/, '')}${path}`, { ...init, headers }, options)
}

function instanceLimits(body: unknown): { characters: number; attachments: number } {
  const instance = isRecord(body) ? body : {}
  const configuration = isRecord(instance.configuration) ? instance.configuration : {}
  const statuses = isRecord(configuration.statuses) ? configuration.statuses : {}
  const limit = (values: unknown[], fallback: number) =>
    values.find((value): value is number => typeof value === 'number' && value >= 0) ?? fallback
  return {
    characters: limit([instance.max_toot_chars, statuses.max_characters], 5_000),
    attachments: limit([instance.max_media_attachments, statuses.max_media_attachments], 4),
  }
}

async function uploadImages(images: Image[], { env, signal }: DeliveryContext): Promise<string[]> {
  const ids: string[] = []
  let polls = 0
  for (const { id, alt } of images) {
    const form = new FormData()
    form.append('file', new File([await loadImage(env, id, signal)], `${id}.webp`, { type: 'image/webp' }))
    if (alt) form.append('description', alt)
    let reply = await call(env, 'media', '/api/v2/media', { method: 'POST', body: form }, { signal })
    const mediaId = field(reply.body, 'id')
    if (!isOk(reply)) throw failure('Pleroma media', reply)
    if (!mediaId) throw new DeliveryError('retryable', 'Pleroma media の応答が不正です')
    // 202 と 206 は変換中を表す
    while (reply.status !== 200) {
      if (polls++ >= MAX_POLLS) throw new DeliveryError('retryable', 'Pleroma の画像の処理が終わりませんでした')
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
      reply = await call(env, 'media', `/api/v1/media/${encodeURIComponent(mediaId)}`, {}, { signal })
      if (!isOk(reply)) throw failure('Pleroma media', reply)
    }
    ids.push(mediaId)
  }
  return ids
}

/** 結果不明のとき、同じキーの再送だけでは重複を防げない場合。キーを変えた後もこれに当たる */
function needsLookup({ delivery }: DeliveryContext): boolean {
  if (!delivery.uncertain) return false
  const first = delivery.firstAttemptAt ?? 0
  return Date.now() - first > KEY_TRUSTED_MS || tidTime(delivery.remoteKey!) > first + 1_000
}

/** 最初の試行以降の自分の投稿から、同じ内容のものを探す */
async function findPosted(payload: Payload, { env, delivery, signal }: DeliveryContext): Promise<{ id: string; url: string } | undefined> {
  const account = await call(env, 'verify_credentials', '/api/v1/accounts/verify_credentials', {}, { signal })
  if (!isOk(account)) throw failure('Pleroma verify_credentials', account)
  const accountId = field(account.body, 'id')
  if (!accountId) throw new DeliveryError('retryable', 'Pleroma verify_credentials の応答が不正です')

  const since = (delivery.firstAttemptAt ?? 0) - CLOCK_SKEW_MS
  let maxId: string | undefined
  for (let page = 0; page < LOOKUP_PAGES; page++) {
    const query = new URLSearchParams({ limit: String(LOOKUP_LIMIT), exclude_reblogs: 'true', ...(maxId && { max_id: maxId }) })
    const reply = await call(env, 'account statuses', `/api/v1/accounts/${encodeURIComponent(accountId)}/statuses?${query}`, {}, { signal })
    if (!isOk(reply)) throw failure('Pleroma account statuses', reply)
    if (!Array.isArray(reply.body)) throw new DeliveryError('retryable', 'Pleroma account statuses の応答が不正です')
    const statuses: unknown[] = reply.body
    const recent = statuses.filter((status) => Date.parse(field(status, 'created_at') ?? '') >= since)
    const match = recent.find((status) => isSamePost(status, payload))
    if (match) return postedStatus(match)
    if (recent.length < statuses.length || statuses.length === 0) return undefined
    maxId = field(statuses.at(-1), 'id')
  }
  // 最初の試行の時刻までさかのぼれなければ、送ると重複するおそれがある
  throw new DeliveryError('permanent', 'Pleroma に投稿済みかどうかを確認できませんでした')
}

function isSamePost(status: unknown, payload: Payload): boolean {
  if (!isRecord(status)) return false
  const attachments = Array.isArray(status.media_attachments) ? status.media_attachments.length : 0
  const plain = isRecord(status.pleroma) ? field(status.pleroma.content, 'text/plain') : undefined
  const text = plain ?? (field(status, 'content') ?? '').replace(/<[^>]*>/g, '')
  return attachments === payload.images.length && comparable(text) === comparable(payload.status)
}

const ENTITIES: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&amp;': '&' }

/** 改行は <br> になり、@user@host は @user と表示されるため、その差を除いて比べる */
function comparable(text: string): string {
  return text
    .replace(/&(?:lt|gt|quot|#39|amp);/g, (entity) => ENTITIES[entity]!)
    .replace(/(@[\w.-]+)@[\w.-]+/g, '$1')
    .replace(/\s+/g, '')
}

function postedStatus(status: unknown): { id: string; url: string } | undefined {
  const id = field(status, 'id')
  const url = field(status, 'url')
  return id && url ? { id, url } : undefined
}
