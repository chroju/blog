import { HttpError, badRequest, logError } from './http.ts'

/** Images binding の入力の上限は 20 MB */
export const MAX_IMAGE_BYTES = 20_000_000
const MAX_EDGE = 2048

export interface ProcessedImage {
  bytes: Uint8Array
  contentType: 'image/webp'
  width: number
  height: number
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end))
}

/** 申告された MIME は信用せず、先頭のバイト列で形式を判定する。SVG など許可しない形式は null */
export function detectImageType(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (ascii(bytes, 0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png'
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'image/webp'
  if (/^GIF8[79]a$/.test(ascii(bytes, 0, 6))) return 'image/gif'
  if (ascii(bytes, 4, 8) === 'ftyp') {
    const end = Math.min(new DataView(bytes.buffer, bytes.byteOffset).getUint32(0), bytes.length, 128)
    // 8〜12 が主ブランド、16 以降が互換ブランド
    for (let i = 8; i + 4 <= end; i += 4) {
      if (i !== 12 && /^avi[fs]$/.test(ascii(bytes, i, i + 4))) return 'image/avif'
    }
  }
  return null
}

const KEPT_CHUNKS = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP'])
const VP8X_EXIF_AND_XMP = 0x08 | 0x04

/**
 * WebP から描画に要るチャンク以外を除く。
 * Images は WebP の出力にも EXIF の著作権情報や C2PA を残し、binding には metadata の指定がない。
 * さらに変換が不要と判断した画像は元のまま返すため、位置情報が残らないことをここで保証する。
 */
export function stripWebpMetadata(bytes: Uint8Array): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const kept: Uint8Array[] = []
  let size = 4
  // RIFF の宣言サイズより後ろのデータは対象にせず、捨てる
  const end = Math.min(bytes.length, view.getUint32(4, true) + 8)
  for (let offset = 12; offset + 8 <= end; ) {
    const length = view.getUint32(offset + 4, true)
    if (offset + 8 + length > end) throw new Error('WebP のチャンクが途中で切れています')
    const next = Math.min(offset + 8 + length + (length % 2), end)
    const name = ascii(bytes, offset, offset + 4)
    if (KEPT_CHUNKS.has(name)) {
      const chunk = bytes.slice(offset, next)
      if (name === 'VP8X') chunk[8]! &= ~VP8X_EXIF_AND_XMP
      kept.push(chunk)
      size += chunk.length
    }
    offset = next
  }

  const out = new Uint8Array(size + 8)
  out.set(bytes.subarray(0, 12))
  new DataView(out.buffer).setUint32(4, size, true)
  let position = 12
  for (const chunk of kept) {
    out.set(chunk, position)
    position += chunk.length
  }
  return out
}

function stream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new Response(bytes).body!
}

/** 検証、縮小、WebP への変換、メタデータの除去を行う。1つでも失敗したら例外にし、元画像は保存しない */
export async function processImage(images: ImagesBinding, file: File): Promise<ProcessedImage> {
  if (file.size > MAX_IMAGE_BYTES) throw new HttpError(413, 'invalid_request', '画像は 20 MB までです')
  const input = new Uint8Array(await file.arrayBuffer())
  if (!detectImageType(input)) throw badRequest('画像は JPEG、PNG、WebP、GIF、AVIF のいずれかにしてください')

  try {
    const result = await images
      .input(stream(input))
      .transform({ width: MAX_EDGE, height: MAX_EDGE, fit: 'scale-down' })
      .output({ format: 'image/webp', quality: 85 })
    const output = new Uint8Array(await new Response(result.image()).arrayBuffer())
    // 大きすぎるアニメーションなどは、変換されず元の形式のまま返る
    if (detectImageType(output) !== 'image/webp') throw badRequest('画像を変換できませんでした')

    const bytes = stripWebpMetadata(output)
    const info = await images.info(stream(bytes))
    if (!('width' in info) || Math.max(info.width, info.height) > MAX_EDGE) throw badRequest('画像を縮小できませんでした')
    return { bytes, contentType: 'image/webp', width: info.width, height: info.height }
  } catch (error) {
    if (error instanceof HttpError) throw error
    logError('media.transform', error)
    // 9422 は無料枠（月5,000件）の超過。画像の誤りではないので、後で再試行できると分かる応答にする
    if ((error as Partial<ImagesError>).code === 9422) {
      throw new HttpError(503, 'temporarily_unavailable', '画像変換の今月の上限に達しました')
    }
    throw badRequest('画像を変換できませんでした')
  }
}
