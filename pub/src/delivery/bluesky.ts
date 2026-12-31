import { isRecord } from '../http.ts'
import { BlueskyClient } from './bluesky-session.ts'
import { type PreparedCard, loadThumbnail, prepareCard, skipped } from './card.ts'
import { compose, linkFacets, plainText } from './compose.ts'
import { type Reply, errorCode, failure, isOk, isServerFailure, withDeadline } from './http.ts'
import { type Image, MAX_IMAGES, loadImage, selectImages, shrinkImage } from './photos.ts'
import { type DeliveryContext, DeliveryError, type SyndicationAdapter } from './types.ts'

const COLLECTION = 'app.bsky.feed.post'
const LIMITS = { graphemes: 300, bytes: 3000, shortenLinks: true }
const MAX_IMAGE_BYTES = 2_000_000
/** サムネイルの取得から送信まで。1回の試行の期限（20秒）のうち、投稿に使う時間を残す */
const THUMBNAIL_TIMEOUT_MS = 8_000

interface Payload {
  record: Record<string, unknown>
  /** 未参照の blob は PDS から消えるため、試行のたびにアップロードして record に加える */
  images: Image[]
  card?: PreparedCard
}

/**
 * rkey と record を固定し、putRecord の swapRecord: null で「なければ作る」にする。
 * 届いたか分からない場合に何度送り直しても、投稿は1つにしかならない。
 */
export const bluesky: SyndicationAdapter = {
  uid: 'bluesky',
  name: 'Bluesky',

  async prepare(item, { env, delivery, signal }): Promise<Payload> {
    const { images, omitted } = await selectImages(item, env, MAX_IMAGES)
    const segments = compose(item, LIMITS, omitted)
    const facets = linkFacets(segments)
    // 画像とカードは同時に付けられない。カードの URL は本文にもあるので、画像を優先する
    const card = images.length ? undefined : await prepareCard(item, signal, delivery.attempts === 1)
    return {
      record: {
        $type: COLLECTION,
        text: plainText(segments),
        createdAt: new Date().toISOString(),
        ...(facets.length && { facets }),
      },
      images,
      ...(card && { card }),
    }
  },

  async deliver(payload, ctx) {
    const { record, images, card } = payload as Payload
    const client = new BlueskyClient(ctx.env, ctx.signal)
    const did = await client.did()
    const rkey = ctx.delivery.remoteKey!
    const posted = { id: `at://${did}/${COLLECTION}/${rkey}`, url: `https://bsky.app/profile/${did}/post/${rkey}` }

    // 届いていれば、画像を送り直さずに終える
    if (ctx.delivery.uncertain && (await exists(client, did, rkey))) return posted

    let embed: Record<string, unknown> | undefined
    if (images.length) embed = { $type: 'app.bsky.embed.images', images: await uploadImages(client, images, ctx) }
    else if (card) embed = { $type: 'app.bsky.embed.external', external: { ...card.external, ...(await uploadThumbnail(client, card, ctx)) } }
    await ctx.confirm()
    const reply = await client.call(
      'com.atproto.repo.putRecord',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo: did, collection: COLLECTION, rkey, swapRecord: null, record: { ...record, ...(embed && { embed }) } }),
      },
      { creates: true }
    )
    if (isOk(reply)) return posted
    // 同じ rkey の投稿が既にある。画像の再変換などで内容が一致しなかっただけなので、成功とみなす
    if (errorCode(reply) === 'InvalidSwap' && (await exists(client, did, rkey, true))) return posted
    const uncertain = isServerFailure(reply) || errorCode(reply) === 'InvalidSwap'
    // 結果不明だった場合は上で投稿がないことを確かめているので、拒否されれば届いていないと分かる
    throw failure('Bluesky putRecord', reply, { uncertain, resolved: !uncertain })
  },
}

async function exists(client: BlueskyClient, did: string, rkey: string, uncertain = false): Promise<boolean> {
  const query = new URLSearchParams({ repo: did, collection: COLLECTION, rkey })
  const reply = await client.call(`com.atproto.repo.getRecord?${query}`, { method: 'GET' }, { creates: uncertain })
  if (isOk(reply)) return true
  if (errorCode(reply) === 'RecordNotFound') return false
  throw failure('Bluesky getRecord', reply, { uncertain })
}

async function uploadImages(client: BlueskyClient, images: Image[], { env, signal }: DeliveryContext): Promise<unknown[]> {
  const uploaded: unknown[] = []
  // メモリに載せる画像を1枚ずつにするため、並列にしない
  for (const { id, alt, width, height } of images) {
    const bytes = await shrinkImage(env.IMAGES, await loadImage(env, id, signal), MAX_IMAGE_BYTES, signal)
    uploaded.push({ image: await uploadBlob(client, bytes, signal), alt, aspectRatio: { width, height } })
  }
  return uploaded
}

/** 画像がなくてもカードは成り立つため、失敗しても投稿は続ける */
async function uploadThumbnail(client: BlueskyClient, { image }: PreparedCard, { env, signal }: DeliveryContext): Promise<{ thumb?: unknown }> {
  if (!image) return {}
  const limit = AbortSignal.any([signal, AbortSignal.timeout(THUMBNAIL_TIMEOUT_MS)])
  const work = async () => {
    const bytes = await loadThumbnail(env.IMAGES, image, limit)
    return bytes ? { thumb: await uploadBlob(client, bytes, limit) } : {}
  }
  try {
    return await withDeadline('サムネイル', limit, work())
  } catch (error) {
    skipped('upload', error)
    return {}
  }
}

async function uploadBlob(client: BlueskyClient, bytes: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<Record<string, unknown>> {
  const init = { method: 'POST', headers: { 'Content-Type': 'image/webp' }, body: bytes }
  const reply = await client.call('com.atproto.repo.uploadBlob', init, { signal })
  if (!isOk(reply)) throw failure('Bluesky uploadBlob', reply)
  return blobOf(reply)
}

function blobOf({ body }: Reply): Record<string, unknown> {
  const blob = isRecord(body) ? body.blob : undefined
  if (!isRecord(blob)) throw new DeliveryError('retryable', 'Bluesky uploadBlob の応答が不正です')
  return blob
}
