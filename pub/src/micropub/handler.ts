import { type TokenInfo, authenticate, authenticateBody, requireScope } from '../auth.ts'
import { runBackground } from '../background.ts'
import {
  createPost,
  deletePost,
  findPostIdByIdempotencyKey,
  getMedia,
  getPost,
  listCategories,
  listPosts,
  undeletePost,
  updatePost,
} from '../db.ts'
import { configuredTargets } from '../delivery/index.ts'
import type { Env } from '../env.ts'
import { type Body, HttpError, badRequest, isRecord, json, parseLimit, singleField } from '../http.ts'
import { discardImages, discardUnusedImages, storeImage } from '../media.ts'
import { parseTargets } from '../targets.ts'
import { isTid, newTid } from '../tid.ts'
import { POST_TYPES, type Post, type PostProperties, type PostType, type StoredPost, citeOf, mediaUrl, postUrl } from '../types.ts'
import { type RawProperties, normalizePost, nowInJapan, toRawProperties } from './normalize.ts'
import { applyUpdate, parseUpdate } from './update.ts'

const POST_TYPE_NAMES: Record<PostType, string> = {
  note: 'Note',
  bookmark: 'Bookmark',
  read: 'Read',
  watch: 'Watch',
  listen: 'Listen',
  photo: 'Photo',
}

/** フォームの項目のうち、投稿の properties ではないもの */
const FORM_CONTROL_FIELDS = new Set(['access_token', 'h', 'action', 'url'])

// ---- POST ----

export async function handleMicropubPost(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { token, body } = await authenticateBody(request, env)
  const action = singleField(body, 'action')
  switch (action) {
    case undefined:
      return create(request, env, ctx, token, body)
    case 'update':
      return update(env, ctx, token, body)
    case 'delete':
    case 'undelete': {
      requireScope(token, 'delete')
      const post = await requirePost(env, singleField(body, 'url'))
      if (action === 'delete') await deletePost(env.DB, post.id, Date.now())
      else await undeletePost(env.DB, post.id, Date.now())
      return new Response(null, { status: 204 })
    }
    default:
      throw badRequest('action は update、delete、undelete のいずれかにしてください')
  }
}

async function create(request: Request, env: Env, ctx: ExecutionContext, token: TokenInfo, body: Body): Promise<Response> {
  requireScope(token, 'create')
  const created = (id: string) => new Response(null, { status: 201, headers: { Location: postUrl(env.BASE_URL, id) } })

  const idempotencyKey = request.headers.get('Idempotency-Key')?.trim() || undefined
  if (idempotencyKey) {
    if (idempotencyKey.length > 255) throw badRequest('Idempotency-Key は255文字までです')
    // 画像の変換をやり直さないよう先に調べる。同時に届いた場合は createPost の一意制約が防ぐ
    const existing = await findPostIdByIdempotencyKey(env.DB, idempotencyKey)
    if (existing) return created(existing)
  }

  const raw = body.kind === 'json' ? propertiesFromJson(body.value) : propertiesFromForm(body.fields)
  const uploads = extractUploads(raw, env)
  const targets = parseTargets(raw.get('mp-syndicate-to') ?? [], env, 'mp-syndicate-to')
  const now = Date.now()
  const post = normalizePost(raw, nowInJapan(now))
  await assertOwnMediaExists(env, post.properties, uploads.map((upload) => upload.id))

  // 入力をすべて検証してから画像を保存する
  const stored: string[] = []
  try {
    for (const { id, file } of uploads) {
      const storedId = await storeImage(env, file)
      stored.push(storedId)
      replacePhotoUrl(post.properties, mediaUrl(env.BASE_URL, id), mediaUrl(env.BASE_URL, storedId))
    }
  } catch (error) {
    await discardImages(env, stored)
    throw error
  }
  try {
    const result = await createPost(env.DB, post, { targets, now, ...(idempotencyKey && { idempotencyKey }) })
    if (result.created) ctx.waitUntil(runBackground(env, { enrichPostId: result.id, deliveryIds: result.deliveryIds }))
    else await discardImages(env, stored)
    return created(result.id)
  } catch (error) {
    await discardUnusedImages(env, stored)
    throw error
  }
}

function replacePhotoUrl(properties: PostProperties, from: string, to: string): void {
  properties.photo = properties.photo?.map((photo) => {
    if (typeof photo === 'string') return photo === from ? to : photo
    return photo.value === from ? { ...photo, value: to } : photo
  })
}

function propertiesFromJson(value: Record<string, unknown>): RawProperties {
  const { type = ['h-entry'], properties } = value
  if (!Array.isArray(type) || type.length !== 1 || type[0] !== 'h-entry') throw badRequest('type は ["h-entry"] にしてください')
  if (!isRecord(properties)) throw badRequest('properties が必要です')
  const raw = toRawProperties(properties)
  // 更新と同じく、命令を properties の外に置くクライアントも受け付ける
  for (const [key, command] of Object.entries(value)) {
    if (key.startsWith('mp-')) raw.set(key, [...(raw.get(key) ?? []), ...(Array.isArray(command) ? command : [command])])
  }
  return raw
}

function propertiesFromForm(fields: Map<string, (string | File)[]>): RawProperties {
  const h = fields.get('h')
  if (h && (h.length !== 1 || h[0] !== 'entry')) throw badRequest('h は entry にしてください')
  const raw: RawProperties = new Map()
  const objects = new Map<string, Record<string, unknown>>()
  for (const [key, values] of fields) {
    if (FORM_CONTROL_FIELDS.has(key)) continue
    // content[html] のような表記は、JSON の {"html": ...} と同じ1つの値にまとめる
    const [, name, subkey] = /^([^[\]]+)(?:\[([^[\]]+)\])?$/.exec(key) ?? []
    if (!name) throw badRequest('フォームの項目名を解釈できません')
    if (subkey === undefined) {
      raw.set(name, [...(raw.get(name) ?? []), ...values])
      continue
    }
    if (values.length > 1) throw badRequest(`${key.slice(0, 50)} は1つだけ指定してください`)
    let object = objects.get(name)
    if (!object) {
      object = Object.create(null) as Record<string, unknown>
      objects.set(name, object)
      raw.set(name, [...(raw.get(name) ?? []), object])
    }
    object[subkey] = values[0]
  }
  return raw
}

/** 直接アップロードされた画像を、仮の URL に置き換える。保存した後に実際の URL へ差し替える */
function extractUploads(raw: RawProperties, env: Env): { id: string; file: File }[] {
  const uploads: { id: string; file: File }[] = []
  const photos = raw.get('photo')
  if (!photos) return uploads
  raw.set(
    'photo',
    photos.map((value) => {
      if (!(value instanceof File)) return value
      // ファイルを選ばずに送信したフォームは、空のファイルを送ってくる
      if (value.size === 0) return ''
      const id = newTid()
      uploads.push({ id, file: value })
      return mediaUrl(env.BASE_URL, id)
    })
  )
  return uploads
}

/** Pub の画像を指す URL は、保存済みのものだけを受け付ける */
async function assertOwnMediaExists(env: Env, properties: PostProperties, uploading: string[] = []): Promise<void> {
  const prefix = mediaUrl(env.BASE_URL, '')
  const ids = (properties.photo ?? [])
    .map((photo) => (typeof photo === 'string' ? photo : photo.value))
    .filter((url) => url.startsWith(prefix))
    .map((url) => url.slice(prefix.length))
    .filter((id) => !uploading.includes(id))
  const wanted = new Set(ids)
  const found = await getMedia(env.DB, [...wanted])
  if (found.length !== wanted.size) throw badRequest('photo に指定された画像が見つかりません')
}

async function update(env: Env, ctx: ExecutionContext, token: TokenInfo, body: Body): Promise<Response> {
  if (body.kind !== 'json') throw badRequest('更新は JSON で指定してください')
  requireScope(token, 'update')
  const ops = parseUpdate(body.value)
  const targets = parseTargets(ops.syndicateTo, env, 'mp-syndicate-to')
  const url = singleField(body, 'url')

  const deliveryIds: string[] = []
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await requirePost(env, url)
    if (current.deletedAt !== null) throw badRequest('削除された投稿は更新できません')
    const { raw, derivedName } = applyUpdate(current, ops)
    const next = normalizePost(raw, current.published)
    await assertOwnMediaExists(env, next.properties)
    const result = await updatePost(env.DB, current, next, { targets, derivedName: next.derivedName ?? derivedName, now: Date.now() })
    deliveryIds.push(...result.deliveryIds)
    if (result.updated) {
      ctx.waitUntil(runBackground(env, { ...(citeOf(next) && { enrichPostId: current.id }), deliveryIds }))
      return new Response(null, { status: 204 })
    }
  }
  throw new HttpError(409, 'conflict', 'ほかの更新と重なりました。もう一度試してください')
}

async function requirePost(env: Env, url: string | undefined): Promise<StoredPost> {
  if (!url) throw badRequest('url が必要です')
  const prefix = postUrl(env.BASE_URL, '')
  const id = url.startsWith(prefix) ? url.slice(prefix.length) : ''
  const post = isTid(id) ? await getPost(env.DB, id) : null
  if (!post) throw badRequest('url に対応する投稿が見つかりません')
  return post
}

// ---- GET ----

export async function handleMicropubQuery(request: Request, env: Env): Promise<Response> {
  const token = await authenticate(request, env)
  const params = new URL(request.url).searchParams
  const syndicateTo = configuredTargets(env)
  switch (params.get('q')) {
    case 'config':
      return json({
        'media-endpoint': mediaUrl(env.BASE_URL, '').slice(0, -1),
        'syndicate-to': syndicateTo,
        'post-types': POST_TYPES.map((type) => ({ type, name: POST_TYPE_NAMES[type] })),
      })
    case 'syndicate-to':
      return json({ 'syndicate-to': syndicateTo })
    case 'category':
      return json({ categories: await listCategories(env.DB) })
    case 'source':
      requireScope(token, 'read')
      return json(await querySource(env, params))
    default:
      throw badRequest('q は config、syndicate-to、source、category のいずれかにしてください')
  }
}

async function querySource(env: Env, params: URLSearchParams): Promise<unknown> {
  const requested = [...params.getAll('properties[]'), ...params.getAll('properties')]
  const source = (post: Post) => {
    const properties: Record<string, unknown> = { ...post.properties, url: [postUrl(env.BASE_URL, post.id)] }
    // 仕様に従い、プロパティを指定された場合は type を含めない
    if (requested.length === 0) return { type: ['h-entry'], properties }
    return { properties: Object.fromEntries(Object.entries(properties).filter(([key]) => requested.includes(key))) }
  }

  if (params.has('url')) {
    const post = await requirePost(env, params.get('url') ?? undefined)
    if (post.deletedAt !== null) throw badRequest('投稿は削除されています')
    return source(post)
  }

  const before = params.get('before')
  if (before !== null && !isTid(before)) throw badRequest('before には投稿の ID を指定してください')
  const limit = parseLimit(params.get('limit'), 20, 100)
  // 続きの有無を知るため、1件多く取得する
  const posts = await listPosts(env.DB, { ...(before !== null && { before }), limit: limit + 1 })
  const page = posts.slice(0, limit)
  return {
    items: page.map(source),
    ...(posts.length > limit && { paging: { before: page.at(-1)!.id } }),
  }
}
