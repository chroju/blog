import { authenticateBody, requireScope } from './auth.ts'
import { deleteMediaRecords, insertMedia } from './db.ts'
import type { Env } from './env.ts'
import { HttpError, badRequest, json, logError } from './http.ts'
import { processImage } from './images.ts'
import { newTid } from './tid.ts'
import { mediaUrl } from './types.ts'

const SERVED_TYPES = new Set(['image/webp'])

function objectKey(id: string): string {
  return `media/${id}`
}

/** 画像を変換して保存する。失敗したときは何も残さない */
export async function storeImage(env: Env, id: string, file: File): Promise<void> {
  const image = await processImage(env.IMAGES, file)
  await env.MEDIA.put(objectKey(id), image.bytes, { httpMetadata: { contentType: image.contentType } })
  try {
    await insertMedia(
      env.DB,
      { id, contentType: image.contentType, size: image.bytes.byteLength, width: image.width, height: image.height },
      Date.now()
    )
  } catch (error) {
    await env.MEDIA.delete(objectKey(id))
    throw error
  }
}

/** 投稿の保存に至らなかった画像を片づける。失敗しても、公開されない画像が残るだけなので続行する */
export async function discardImages(env: Env, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  try {
    await deleteMediaRecords(env.DB, ids)
    await env.MEDIA.delete(ids.map(objectKey))
  } catch (error) {
    logError('media.discard', error, { ids })
  }
}

/** POST /pub/media */
export async function handleMediaUpload(request: Request, env: Env): Promise<Response> {
  const { token, body } = await authenticateBody(request, env)
  requireScope(token, 'media')
  const files = body.kind === 'form' ? (body.fields.get('file') ?? []) : []
  const file = files[0]
  if (files.length !== 1 || !(file instanceof File)) throw badRequest('multipart/form-data の file に画像を1つ指定してください')

  const id = newTid()
  await storeImage(env, id, file)
  const url = mediaUrl(env.BASE_URL, id)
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
