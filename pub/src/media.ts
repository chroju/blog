import { authenticateBody, requireScope } from './auth.ts'
import { deleteMediaRecords, insertMedia, isMediaReferenced } from './db.ts'
import type { Env } from './env.ts'
import { HttpError, badRequest, json, logError } from './http.ts'
import { processImage } from './images.ts'
import { newTid } from './tid.ts'
import { mediaUrl } from './types.ts'

const SERVED_TYPES = new Set(['image/webp'])

function objectKey(id: string): string {
  return `media/${id}`
}

/**
 * 画像を変換して保存し、ID を返す。失敗したときは何も残さない。
 * 先に D1 の行で ID を確保し、R2 にも条件付きで書くため、ID が衝突しても既存の画像には触れない。
 */
export async function storeImage(
  env: Pick<Env, 'DB' | 'MEDIA' | 'IMAGES'>,
  file: File,
  nextId: () => string = newTid
): Promise<string> {
  const { bytes, contentType, width, height } = await processImage(env.IMAGES, file)
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = nextId()
    if (!(await insertMedia(env.DB, { id, contentType, size: bytes.byteLength, width, height }, Date.now()))) continue
    let object: R2Object | null
    try {
      object = await env.MEDIA.put(objectKey(id), bytes, { httpMetadata: { contentType }, onlyIf: { etagDoesNotMatch: '*' } })
    } catch (error) {
      // 書き込めたかどうか分からない R2 のオブジェクトは、既存の画像の可能性もあるため消さない
      await deleteMediaRecords(env.DB, [id])
      throw error
    }
    if (object) return id
    await deleteMediaRecords(env.DB, [id])
  }
  throw new Error('画像の ID を確保できませんでした')
}

/** 投稿に使われないと決まった画像を片づける。失敗しても、使われない画像が残るだけなので続行する */
export async function discardImages(env: Pick<Env, 'DB' | 'MEDIA'>, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  try {
    await deleteMediaRecords(env.DB, ids)
    await env.MEDIA.delete(ids.map(objectKey))
  } catch (error) {
    logError('media.discard', error, { ids })
  }
}

/**
 * 投稿の保存がエラーになった後の片づけ。応答が失われただけで保存されていることがあるため、
 * 投稿がないと確かめられたときだけ消す。
 */
export async function discardUnusedImages(env: Pick<Env, 'DB' | 'MEDIA'>, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  try {
    if (await isMediaReferenced(env.DB, ids)) return
  } catch (error) {
    logError('media.discard', error, { ids })
    return
  }
  await discardImages(env, ids)
}

/** POST /pub/media */
export async function handleMediaUpload(request: Request, env: Env): Promise<Response> {
  const { token, body } = await authenticateBody(request, env)
  requireScope(token, 'media')
  const files = body.kind === 'form' ? (body.fields.get('file') ?? []) : []
  const file = files[0]
  if (files.length !== 1 || !(file instanceof File)) throw badRequest('multipart/form-data の file に画像を1つ指定してください')

  const url = mediaUrl(env.BASE_URL, await storeImage(env, file))
  return json({ url }, 201, { Location: url })
}

/** GET /pub/media/{id} */
export async function serveMedia(request: Request, env: Env, id: string): Promise<Response> {
  const object = await env.MEDIA.get(objectKey(id))
  const contentType = object?.httpMetadata?.contentType
  if (!object || !contentType || !SERVED_TYPES.has(contentType)) {
    throw new HttpError(404, 'not_found', '画像が見つかりません')
  }
  const headers = {
    'Content-Type': contentType,
    ETag: object.httpEtag,
    // 同じ ID の内容は変わらない
    'Cache-Control': 'public, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  }
  // R2 の onlyIf は引用符のない ETag などで例外になるため、自分で比べる
  const known = (request.headers.get('If-None-Match') ?? '').split(',').map((etag) => etag.trim().replace(/^W\//, ''))
  if (known.includes('*') || known.includes(object.httpEtag)) {
    await object.body.cancel()
    return new Response(null, { status: 304, headers })
  }
  return new Response(object.body, { headers })
}
