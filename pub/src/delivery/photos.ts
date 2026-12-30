import { getMedia } from '../db.ts'
import type { Env } from '../env.ts'
import { isTid } from '../tid.ts'
import { mediaUrl } from '../types.ts'
import { withDeadline } from './http.ts'
import { DeliveryError, type SyndicationItem } from './types.ts'

/** 1件の配信で送る画像の上限。Cron の1回の実行で使える外部への要求の数にも効く */
export const MAX_IMAGES = 4

export interface Image {
  id: string
  alt: string
  width: number
  height: number
}

/** 配信する画像。外部の画像と上限を超えた画像は送らず、あれば omitted を true にする */
export async function selectImages(item: SyndicationItem, env: Env, max: number): Promise<{ images: Image[]; omitted: boolean }> {
  const photos = item.kind === 'post' ? (item.post.properties.photo ?? []) : []
  const prefix = mediaUrl(env.BASE_URL, '')
  const uploaded = photos.flatMap((photo) => {
    const { value, alt } = typeof photo === 'string' ? { value: photo, alt: '' } : photo
    const id = value.startsWith(prefix) ? value.slice(prefix.length) : ''
    return isTid(id) ? [{ id, alt }] : []
  })
  const records = new Map((await getMedia(env.DB, uploaded.map((photo) => photo.id))).map((media) => [media.id, media]))
  const images = uploaded.flatMap(({ id, alt }) => {
    const media = records.get(id)
    return media ? [{ id, alt, width: media.width, height: media.height }] : []
  })
  const selected = images.slice(0, Math.min(max, MAX_IMAGES))
  return { images: selected, omitted: selected.length < photos.length }
}

export async function loadImage(env: Env, id: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const read = async () => {
    const object = await env.MEDIA.get(`media/${id}`)
    return object && new Uint8Array(await object.arrayBuffer())
  }
  let bytes: Uint8Array<ArrayBuffer> | null
  try {
    bytes = await withDeadline('画像の読み込み', signal, read())
  } catch (error) {
    throw error instanceof DeliveryError ? error : new DeliveryError('retryable', '画像を読み込めませんでした')
  }
  if (!bytes) throw new DeliveryError('permanent', `画像 ${id} が保存されていません`)
  return bytes
}

/** 保存時の設定（2048px、品質85）で収まらない画像に、順に試す設定 */
const SMALLER = [
  { edge: 2048, quality: 65 },
  { edge: 1600, quality: 60 },
  { edge: 1024, quality: 50 },
]

export async function shrinkImage(
  images: ImagesBinding,
  bytes: Uint8Array<ArrayBuffer>,
  maxBytes: number,
  signal: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> {
  if (bytes.length <= maxBytes) return bytes
  for (const { edge, quality } of SMALLER) {
    const encode = async () => {
      const result = await images
        .input(new Response(bytes).body!)
        .transform({ width: edge, height: edge, fit: 'scale-down' })
        .output({ format: 'image/webp', quality })
      return new Uint8Array(await new Response(result.image()).arrayBuffer())
    }
    let output: Uint8Array<ArrayBuffer>
    try {
      output = await withDeadline('画像の縮小', signal, encode())
    } catch (error) {
      throw error instanceof DeliveryError ? error : new DeliveryError('retryable', '画像を縮小できませんでした')
    }
    if (output.length <= maxBytes) return output
  }
  throw new DeliveryError('permanent', `画像を ${maxBytes} バイト以下に縮小できませんでした`)
}
