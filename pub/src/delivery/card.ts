import { detectImageType } from '../images.ts'
import { fetchExternal, fetchPage } from '../page.ts'
import { type Card, cardOf, cutDescription } from './compose.ts'
import { withDeadline } from './http.ts'
import type { SyndicationItem } from './types.ts'

const MAX_SOURCE_BYTES = 10_000_000
/** lexicon の thumb の上限 */
const MAX_THUMBNAIL_BYTES = 1_000_000
/** 一般的な OGP 画像（1200x630）が収まる大きさ */
const MAX_EDGE = 1200

export interface PreparedCard {
  external: Card
  /** サムネイルにする画像の URL */
  image?: string
}

/**
 * リンクカードを作り、リンク先の説明文と画像で補う。補えなくても配信は続ける。
 * ページの解析が CPU の上限で打ち切られても次は送れるよう、fetches は最初の試行だけ true にする。
 */
export async function prepareCard(item: SyndicationItem, signal: AbortSignal, fetches: boolean): Promise<PreparedCard | undefined> {
  const external = cardOf(item)
  if (!external) return undefined
  if (!fetches) return { external }
  // 対象に URL がなく、Pub の投稿自身を指す場合は、取得しても得るものがない
  if (item.kind === 'post' && external.uri === item.url) return { external }
  try {
    const page = await fetchPage(external.uri, signal)
    if (!page) return { external }
    return {
      external: { ...external, description: external.description || cutDescription(page.description ?? '') },
      ...(page.image && { image: page.image }),
    }
  } catch (error) {
    skipped('page', error)
    return { external }
  }
}

/** サムネイルを取得して縮小する。使えない画像なら undefined を返し、カードは画像なしで送る */
export async function loadThumbnail(images: ImagesBinding, url: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer> | undefined> {
  try {
    const { response } = await fetchExternal(url, 'image/*', signal)
    const source = await readImage(response)
    if (!source || !detectImageType(source)) throw new Error('使える画像ではありません')
    const convert = async () => {
      const result = await images
        .input(new Response(source).body!)
        .transform({ width: MAX_EDGE, height: MAX_EDGE, fit: 'scale-down' })
        .output({ format: 'image/webp', quality: 80, anim: false })
      return new Uint8Array(await new Response(result.image()).arrayBuffer())
    }
    const bytes = await withDeadline('サムネイルの変換', signal, convert())
    if (detectImageType(bytes) !== 'image/webp' || bytes.length > MAX_THUMBNAIL_BYTES) throw new Error('変換した画像を使えません')
    return bytes
  } catch (error) {
    skipped('image', error)
    return undefined
  }
}

async function readImage(response: Response): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (!response.ok || !response.body || Number(response.headers.get('Content-Length') ?? 0) > MAX_SOURCE_BYTES) {
    await response.body?.cancel()
    return undefined
  }
  const chunks: Uint8Array[] = []
  let length = 0
  // Content-Length は省略や偽りがあり得るため、読みながら確かめる。途中で抜けると残りは破棄される
  for await (const chunk of response.body) {
    length += chunk.length
    if (length > MAX_SOURCE_BYTES) return undefined
    chunks.push(chunk)
  }
  const bytes = new Uint8Array(length)
  let position = 0
  for (const chunk of chunks) {
    bytes.set(chunk, position)
    position += chunk.length
  }
  return bytes
}

/** 例外の文言には URL などが入り得るため、種類だけを残す */
export function skipped(step: string, error: unknown): void {
  console.error(JSON.stringify({ event: 'delivery.card_incomplete', step, error: error instanceof Error ? error.name : typeof error }))
}
