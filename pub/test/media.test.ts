import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Resvg } from '@resvg/resvg-js'
import { detectImageType, processImage, stripWebpMetadata } from '../src/images.ts'
import { TOKEN, assertError, idOf, location, mockNetwork, startPub } from './helper.ts'

const network = mockNetwork()
const pub = startPub()

const svg = (width: number, height: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#28a"/></svg>`
const png = (width = 8, height = 6) => new Uint8Array(new Resvg(svg(width, height)).render().asPng())
const file = (bytes: Uint8Array<ArrayBuffer> | string, type = 'image/png') => new File([bytes], 'a.png', { type })

function upload(...files: File[]): Promise<Response> {
  const body = new FormData()
  for (const item of files) body.append('file', item)
  return pub.authed('/pub/media', { method: 'POST', body })
}

test('縮小した WebP として保存し、キャッシュ可能な形で配信する', async () => {
  const url = await location(await upload(file(png(3000, 1500))))
  assert.match(url, /\/pub\/media\/[2-7a-z]{13}$/)
  const row = await pub.db.prepare('SELECT * FROM media WHERE id = ?').bind(idOf(url)).first()
  assert.deepEqual([row!.content_type, row!.width, row!.height], ['image/webp', 2048, 1024])

  const path = new URL(url).pathname
  const response = await pub.request(path)
  const bytes = new Uint8Array(await response.arrayBuffer())
  assert.equal(detectImageType(bytes), 'image/webp')
  assert.equal(bytes.length, row!.size)
  assert.equal(response.headers.get('Content-Type'), 'image/webp')
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff')
  assert.match(response.headers.get('Cache-Control')!, /immutable/)
  assert.match(response.headers.get('Content-Security-Policy')!, /default-src 'none'/)

  const etag = response.headers.get('ETag')!
  const cached = await pub.request(path, { headers: { 'If-None-Match': etag } })
  assert.equal(cached.status, 304)
  assert.equal(cached.headers.get('ETag'), etag)
  assert.equal((await pub.request(path, { headers: { 'If-None-Match': '"other"' } })).status, 200)
  // 引用符のない不正な値や弱い ETag でもエラーにしない
  assert.equal((await pub.request(path, { headers: { 'If-None-Match': 'broken' } })).status, 200)
  assert.equal((await pub.request(path, { headers: { 'If-None-Match': `W/${etag}` } })).status, 304)
  const head = await pub.request(path, { method: 'HEAD' })
  assert.deepEqual([head.status, head.headers.get('ETag'), await head.text()], [200, etag, ''])
})

test('SVG、偽の MIME、壊れた画像を拒否し、何も残さない', async () => {
  const before = await pub.count('media')
  for (const item of [
    file(svg(1, 1), 'image/svg+xml'),
    file(svg(1, 1), 'image/png'),
    file('<html><script>alert(1)</script>', 'image/jpeg'),
    file(png().slice(0, 40)),
    file(''),
  ]) {
    await assertError(await upload(item), 400)
  }
  await assertError(await upload(), 400)
  await assertError(await upload(file(png()), file(png())), 400)
  await assertError(await upload(file(new Uint8Array(20_000_001))), 413)
  assert.equal(await pub.count('media'), before)
  assert.equal((await pub.bucket.list()).objects.length, before)
})

test('許可していない形式のオブジェクトは配信しない', async () => {
  await pub.bucket.put('media/3222222222223', '<script>', { httpMetadata: { contentType: 'text/html' } })
  assert.equal((await pub.request('/pub/media/3222222222223')).status, 404)
  await pub.bucket.delete('media/3222222222223')
})

test('投稿と同時に画像をアップロードできる', async () => {
  const body = new FormData()
  body.append('access_token', TOKEN)
  body.append('content', '散歩')
  body.append('photo[]', file(png()))
  body.append('photo[]', file(png()))
  body.append('mp-photo-alt[]', '')
  body.append('mp-photo-alt[]', '二枚目')
  const url = await location(await pub.request('/pub/micropub', { method: 'POST', body }))
  assert.equal(await pub.typeOf(url), 'photo')
  const [first, second] = (await pub.source(url)).photo!
  assert.equal(second.alt, '二枚目')
  for (const photo of [first, second.value]) {
    assert.equal((await pub.request(new URL(photo).pathname)).headers.get('Content-Type'), 'image/webp')
  }
  // アップロード済みの画像は別の投稿からも参照できる
  await pub.created({ photo: [first] })
})

test('投稿を保存できなければ画像も残さない', async () => {
  const before = [await pub.count('media'), await pub.count('posts'), (await pub.bucket.list()).objects.length]
  const send = (fields: Record<string, string>, files: File[], headers: Record<string, string> = {}) => {
    const body = new FormData()
    for (const [key, value] of Object.entries(fields)) body.append(key, value)
    for (const item of files) body.append('photo[]', item)
    return pub.authed('/pub/micropub', { method: 'POST', body, headers })
  }
  await assertError(await send({ 'post-status': 'draft' }, [file(png())]), 400)
  await assertError(await send({}, [file(png()), file(svg(1, 1))]), 400)
  assert.deepEqual([await pub.count('media'), await pub.count('posts'), (await pub.bucket.list()).objects.length], before)

  const urls = await Promise.all([1, 2, 3].map(async () => location(await send({}, [file(png())], { 'Idempotency-Key': 'photo' }))))
  assert.equal(new Set(urls).size, 1)
  assert.equal(await pub.count('media'), before[0]! + 1)
  assert.equal((await pub.bucket.list()).objects.length, before[2]! + 1)
})

test('外部の画像は取得せず、リンクとして保存する', async () => {
  network.respond(() => new Response(null, { status: 500 }))
  const url = await pub.created({ photo: ['https://example.com/a.jpg'] })
  assert.deepEqual((await pub.source(url)).photo, ['https://example.com/a.jpg'])
  assert.deepEqual(network.requests, [])
})

// ---- 変換結果の後処理 ----

function chunk(name: string, data: number[]): number[] {
  const { length } = data
  return [...Buffer.from(name, 'latin1'), length & 255, (length >> 8) & 255, 0, 0, ...data, ...(length % 2 ? [0] : [])]
}
function webp(...chunks: number[][]): Uint8Array<ArrayBuffer> {
  const body = [...Buffer.from('WEBP'), ...chunks.flat()]
  return Uint8Array.from([...Buffer.from('RIFF'), body.length & 255, (body.length >> 8) & 255, 0, 0, ...body])
}
const EXIF = chunk('EXIF', [1, 2, 3])
const XMP = chunk('XMP ', [4, 5])
const C2PA = chunk('C2PA', [6])
const FRAME = chunk('VP8L', [0x2f, 7, 0, 0, 0])

test('WebP から描画に不要なチャンクを除く', () => {
  const dirty = webp(chunk('VP8X', [0x1c, 0, 0, 0, 7, 0, 0, 5, 0, 0]), EXIF, FRAME, XMP, C2PA)
  const clean = webp(chunk('VP8X', [0x10, 0, 0, 0, 7, 0, 0, 5, 0, 0]), FRAME)
  assert.deepEqual(stripWebpMetadata(dirty), clean)
  assert.deepEqual(stripWebpMetadata(clean), clean)
  assert.deepEqual(stripWebpMetadata(Uint8Array.from([...clean, 1, 2, 3])), clean)
  assert.throws(() => stripWebpMetadata(webp([...FRAME.slice(0, 4), 200, 0, 0, 0, 1])))
})

test('変換されずに返った画像からもメタデータを除き、WebP でなければ拒否する', async () => {
  const fake = (output: Uint8Array | Error, info = { width: 8, height: 6 }) =>
    ({
      input: () => ({
        transform: () => ({
          output: async () => {
            if (output instanceof Error) throw output
            return { image: () => new Response(output as Uint8Array<ArrayBuffer>).body }
          },
        }),
      }),
      info: async () => info,
    }) as unknown as ImagesBinding

  const { bytes } = await processImage(fake(webp(EXIF, FRAME)), file(png()))
  assert.deepEqual(bytes, webp(FRAME))
  await assert.rejects(processImage(fake(png()), file(png())), { status: 400 })
  await assert.rejects(processImage(fake(webp(FRAME), { width: 4000, height: 10 }), file(png())), { status: 400 })
  await assert.rejects(processImage(fake(Object.assign(new Error('limit'), { code: 9422 })), file(png())), { status: 503 })
})

test('形式をバイト列で判定する', () => {
  const type = (value: string) => detectImageType(new Uint8Array(Buffer.from(value, 'latin1')))
  assert.equal(type('\xff\xd8\xff\xe0'), 'image/jpeg')
  assert.equal(type('GIF89a'), 'image/gif')
  assert.equal(type('\0\0\0\x1cftypavif\0\0\0\0mif1miaf'), 'image/avif')
  assert.equal(type('\0\0\0\x18ftypmif1\0\0\0\0avifmiaf'), 'image/avif')
  assert.equal(type('\0\0\0\x18ftypheic\0\0\0\0mif1heic'), null)
  assert.equal(type(''), null)
  assert.equal(type('<svg'), null)
})
