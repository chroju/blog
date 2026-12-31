import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { deflateSync, crc32 } from 'node:zlib'
import { randomBytes } from 'node:crypto'
import { BlueskyClient } from '../src/delivery/bluesky-session.ts'
import { bluesky as adapter } from '../src/delivery/bluesky.ts'
import { processDeliveries } from '../src/delivery/index.ts'
import { claimDelivery, recordCanceled, recordFailure, savePayload, sweepDue } from '../src/delivery/store.ts'
import type { DeliveryContext, SyndicationItem } from '../src/delivery/types.ts'
import type { Env } from '../src/env.ts'
import { DID, FakeSns, SECRETS } from './delivery-sns.ts'
import { eventually, idOf, location, mockNetwork, startPub } from './helper.ts'

const network = mockNetwork()
const pub = startPub({ secrets: SECRETS })
const HOUR = 3_600_000
let sns: FakeSns

interface Row {
  id: string
  target: string
  status: string
  payload: string | null
  remote_key: string
  attempts: number
  next_attempt_at: number | null
  uncertain: number
  last_error: string | null
  remote_id: string | null
  remote_url: string | null
}

beforeEach(async () => {
  for (const table of ['delivery_attempts', 'deliveries', 'posts', 'announcements', 'service_state']) {
    await pub.db.prepare(`DELETE FROM ${table}`).run()
  }
  sns = new FakeSns(network)
  pub.server.clearLogs()
})

/** どのテストの後でも、ログ、last_error、履歴に認証情報が出ていないことを確かめる */
afterEach(async () => {
  const { results } = await pub.db
    .prepare('SELECT last_error AS e FROM deliveries UNION ALL SELECT error FROM delivery_attempts')
    .all<{ e: string | null }>()
  const output = JSON.stringify([results, pub.server.getLogs()])
  assert.doesNotMatch(output, /secret-|Bearer/)
})

async function rows(url: string): Promise<Record<string, Row>> {
  const { results } = await pub.db.prepare('SELECT * FROM deliveries WHERE source_id = ?').bind(idOf(url)).all<Row>()
  return Object.fromEntries(results.map((row) => [row.target, row]))
}

/** 応答後に始まる最初の試行が、すべて終わるのを待つ */
async function publish(properties: Record<string, unknown[]>, targets: string[]): Promise<string> {
  const url = await pub.created({ ...properties, 'mp-syndicate-to': targets })
  await settled(url)
  return url
}

const settled = (url: string) =>
  eventually(() => rows(url), (all) => Object.values(all).every((row) => row.status !== 'delivering' && (row.attempts > 0 || row.status === 'canceled')))

const cron = async () => assert.equal((await pub.worker.scheduled({ cron: '*/15 * * * *' })).outcome, 'ok')

/** 再試行の時刻になったことにして Cron を動かす */
async function retryNow(): Promise<void> {
  await pub.db.prepare(`UPDATE deliveries SET next_attempt_at = 0 WHERE status = 'pending'`).run()
  await cron()
}

/** 最初の試行を ms だけ前に行ったことにする */
const age = (ms: number) => pub.db.prepare('UPDATE deliveries SET first_attempt_at = first_attempt_at - ?').bind(ms).run()

/** 送信後に Worker が停止したのと同じ状態にする。結果を記録できず、行は確保されたまま残る */
async function crashAfterSend(target: string, properties: Record<string, unknown[]> = { content: ['本文'] }): Promise<string> {
  await pub.db.prepare(`CREATE TRIGGER fail_record BEFORE UPDATE ON deliveries WHEN NEW.status = 'succeeded' BEGIN SELECT RAISE(ABORT, 'test'); END`).run()
  let url: string
  try {
    url = await pub.created({ ...properties, 'mp-syndicate-to': [target] })
    await eventually(async () => pub.server.getLogs(), (logs) => logs.some((log) => log.message.includes('delivery.success_not_recorded')))
  } finally {
    await pub.db.prepare('DROP TRIGGER fail_record').run()
  }
  assert.equal((await rows(url))[target]!.status, 'delivering')
  return url
}
const expireLease = () => pub.db.prepare(`UPDATE deliveries SET lease_until = 1 WHERE status = 'delivering'`).run()

const failWith = (status: number, body: unknown = {}, headers: Record<string, string> = {}) => Response.json(body, { status, headers })

function noisePng(size: number): Uint8Array<ArrayBuffer> {
  const raw = Buffer.alloc((size * 3 + 1) * size)
  randomBytes(raw.length).copy(raw)
  for (let y = 0; y < size; y++) raw[y * (size * 3 + 1)] = 0
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const [length, crc] = [Buffer.alloc(4), Buffer.alloc(4)]
    length.writeUInt32BE(data.length)
    crc.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, crc])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header.set([8, 2, 0, 0, 0], 8)
  const png = [Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]
  return new Uint8Array(Buffer.concat(png))
}

async function upload(size: number): Promise<string> {
  const body = new FormData()
  body.append('file', new File([noisePng(size)], 'a.png', { type: 'image/png' }))
  return location(await pub.authed('/pub/media', { method: 'POST', body }))
}

describe('配信', () => {
  test('両方に送り、SNS 上の ID と URL を記録する', async () => {
    const all = await rows(await publish({ content: ['こんにちは'] }, ['bluesky', 'pleroma']))
    const { bluesky, pleroma } = all as { bluesky: Row; pleroma: Row }
    assert.deepEqual([bluesky.status, pleroma.status], ['succeeded', 'succeeded'])
    assert.equal(bluesky.remote_id, `at://${DID}/app.bsky.feed.post/${bluesky.remote_key}`)
    assert.equal(bluesky.remote_url, `https://bsky.app/profile/${DID}/post/${bluesky.remote_key}`)
    assert.deepEqual([pleroma.remote_id, pleroma.remote_url], ['1', 'https://pleroma.example/notice/1'])
    assert.match(bluesky.remote_key, /^[2-7a-j][2-7a-z]{12}$/)

    assert.equal(sns.records.get(bluesky.remote_key).text, 'こんにちは')
    assert.deepEqual(sns.last('statuses').json, { status: 'こんにちは', visibility: 'public', content_type: 'text/plain' })
    assert.equal(sns.last('statuses').headers.get('Idempotency-Key'), pleroma.remote_key)
    const attempts = await pub.db.prepare('SELECT outcome, finished_at FROM delivery_attempts').all()
    assert.deepEqual(attempts.results.map((row) => row.outcome), ['succeeded', 'succeeded'])

    const total = sns.calls.length
    await cron()
    assert.equal(sns.calls.length, total)
  })

  test('一方の失敗は他方に影響せず、失敗した方だけを再試行する', async () => {
    sns.intercept = (name) => (name === 'statuses' ? failWith(503) : undefined)
    const url = await publish({ content: ['x'] }, ['bluesky', 'pleroma'])
    let all = await rows(url)
    assert.deepEqual([all.bluesky!.status, all.pleroma!.status, all.pleroma!.last_error], ['succeeded', 'pending', 'Pleroma statuses: HTTP 503'])
    assert.equal(pub.server.getLogs().filter((log) => log.message.includes('delivery.attempt_failed')).length, 1)

    sns.intercept = () => undefined
    await retryNow()
    all = await rows(url)
    assert.deepEqual([all.pleroma!.status, all.pleroma!.attempts, all.pleroma!.last_error], ['succeeded', 2, null])
    assert.deepEqual([sns.count('putRecord'), sns.count('statuses'), sns.statuses.length], [1, 2, 1])
  })

  test('15分、30分、1時間、2時間の間隔で5回まで試し、手動で再開できる', async () => {
    sns.intercept = (name) => (name === 'createSession' ? failWith(502) : undefined)
    const url = await publish({ content: ['x'] }, ['bluesky'])
    for (const minutes of [15, 30, 60, 120]) {
      const { bluesky } = await rows(url)
      assert.deepEqual([bluesky!.status, bluesky!.uncertain], ['pending', 0])
      const wait = (bluesky!.next_attempt_at! - Date.now()) / 60_000
      // 15分ごとの Cron に間に合うよう、1分早めている
      assert.ok(wait > minutes - 1.2 && wait <= minutes - 0.9, `${minutes}: ${wait}`)
      await cron()
      assert.equal((await rows(url)).bluesky!.attempts, bluesky!.attempts, '時刻になる前は試さない')
      await retryNow()
    }
    const failed = (await rows(url)).bluesky!
    assert.deepEqual([failed.status, failed.attempts, failed.next_attempt_at, failed.last_error], ['failed', 5, null, 'Bluesky createSession: HTTP 502'])
    await retryNow()
    assert.equal(sns.count('createSession'), 5)
    assert.equal(await pub.count('delivery_attempts'), 5)

    sns.intercept = () => undefined
    assert.equal((await pub.authed(`/pub/deliveries/${failed.id}/retry`, { method: 'POST' })).status, 202)
    const done = (await settled(url)).bluesky!
    assert.deepEqual([done.status, done.attempts, done.remote_key, done.payload], ['succeeded', 1, failed.remote_key, failed.payload])
  })

  test('恒久的なエラーは直ちに失敗にする', async () => {
    sns.intercept = (name) =>
      name === 'createSession' ? failWith(401, { error: 'AuthenticationRequired' }) : name === 'statuses' ? failWith(422, { error: 'rejected' }) : undefined
    const all = await rows(await publish({ content: ['x'] }, ['bluesky', 'pleroma']))
    assert.deepEqual(
      [all.bluesky, all.pleroma].map((row) => [row!.status, row!.attempts, row!.uncertain, row!.last_error]),
      [
        ['failed', 1, 0, 'Bluesky createSession: HTTP 401 (AuthenticationRequired)'],
        ['failed', 1, 0, 'Pleroma statuses: HTTP 422'],
      ]
    )
  })

  test('Retry-After が次の間隔より長ければ従う', async () => {
    sns.intercept = (name) => (name === 'putRecord' ? failWith(429, { error: 'RateLimitExceeded' }, { 'Retry-After': '7200' }) : undefined)
    const url = await publish({ content: ['x'] }, ['bluesky'])
    const { bluesky } = await rows(url)
    assert.deepEqual([bluesky!.status, bluesky!.uncertain], ['pending', 0])
    assert.ok(Math.abs(bluesky!.next_attempt_at! - Date.now() - 2 * HOUR) < 60_000)
  })

  test('同時に実行しても1回だけ送る', async () => {
    sns.intercept = (name) => (name === 'instance' || name === 'createSession' ? failWith(503) : undefined)
    const url = await publish({ content: ['x'] }, ['bluesky', 'pleroma'])
    sns.intercept = async (name, proceed) => {
      if (name !== 'putRecord' && name !== 'statuses') return undefined
      await new Promise((resolve) => setTimeout(resolve, 100))
      return proceed()
    }
    await pub.db.prepare('UPDATE deliveries SET next_attempt_at = 0').run()
    await Promise.all([cron(), cron(), cron()])
    assert.deepEqual([sns.count('putRecord'), sns.count('statuses')], [1, 1])
    assert.deepEqual(Object.values(await rows(url)).map((row) => [row.status, row.attempts]), [['succeeded', 2], ['succeeded', 2]])
    assert.equal(await pub.count('delivery_attempts'), 4)
  })

  test('送信中の行は、リースが切れるまで横取りしない', async () => {
    const url = await crashAfterSend('pleroma')
    await cron()
    assert.deepEqual([(await rows(url)).pleroma!.status, sns.count('statuses')], ['delivering', 1])
  })

  for (const target of ['bluesky', 'pleroma']) {
    test(`送信後に中断しても重複しない: ${target}`, async () => {
      const url = await crashAfterSend(target)
      await expireLease()
      await cron()
      const row = (await rows(url))[target]!
      assert.deepEqual([row.status, row.attempts, row.uncertain], ['succeeded', 2, 0])
      assert.ok(row.remote_url)
      assert.equal(sns.records.size + sns.statuses.length, 1)
      const { results } = await pub.db.prepare('SELECT outcome FROM delivery_attempts ORDER BY id').all()
      assert.deepEqual(results.map((attempt) => attempt.outcome), ['interrupted', 'succeeded'])
    })
  }

  test('最後の試行が中断したら、6回目は試さず失敗にする', async () => {
    const url = await crashAfterSend('pleroma')
    await pub.db.prepare('UPDATE deliveries SET attempts = 5, lease_until = 1').run()
    await cron()
    const row = (await rows(url)).pleroma!
    assert.deepEqual([row.status, row.uncertain, row.last_error, sns.count('statuses')], ['failed', 1, '最後の試行が中断しました', 1])
  })

  test('削除した投稿は、再試行待ちでも中断した試行でも送らない', async () => {
    sns.intercept = (name) => (name === 'createSession' ? failWith(503) : undefined)
    const url = await publish({ content: ['x'] }, ['bluesky'])
    // 送信中に削除された後の状態
    await pub.db.prepare('UPDATE posts SET deleted_at = 1 WHERE id = ?').bind(idOf(url)).run()
    sns.intercept = () => undefined
    const before = sns.calls.length
    await retryNow()
    assert.equal((await rows(url)).bluesky!.status, 'canceled')

    await pub.db.prepare(`UPDATE deliveries SET status = 'delivering', lease_until = 1`).run()
    await cron()
    assert.deepEqual([(await rows(url)).bluesky!.status, sns.calls.length], ['canceled', before])
  })

  for (const [target, step] of [['bluesky', 'uploadBlob'], ['pleroma', 'media']] as const) {
    test(`確保した後、送る直前までに削除されたら送らない: ${target}`, async () => {
      const image = await upload(8)
      sns.intercept = async (name) => {
        if (name === step) await pub.db.prepare('UPDATE posts SET deleted_at = 1').run()
        return undefined
      }
      const url = await publish({ content: ['x'], photo: [image] }, [target])
      const row = (await rows(url))[target]!
      assert.deepEqual([row.status, row.uncertain, row.next_attempt_at, sns.count(step)], ['canceled', 0, null, 1])
      assert.equal(sns.records.size + sns.statuses.length, 0)
      assert.equal(await pub.db.prepare('SELECT outcome FROM delivery_attempts').first('outcome'), 'canceled')
    })
  }

  test('再試行では、編集後でも最初に確定した内容を送る', async () => {
    sns.intercept = (name) => (name === 'putRecord' ? failWith(503) : undefined)
    const url = await publish({ content: ['最初'] }, ['bluesky'])
    await pub.postJson('/pub/micropub', { action: 'update', url, replace: { content: ['編集後'] } })
    sns.intercept = () => undefined
    await retryNow()
    assert.deepEqual([...sns.records.values()].map((record) => record.text), ['最初'])
  })

  test('応答や例外に含まれる認証情報を、エラーとログに出さない', async () => {
    const leak = `Bearer ${SECRETS.PLEROMA_ACCESS_TOKEN} ${SECRETS.BLUESKY_APP_PASSWORD}`
    sns.intercept = (name) => {
      if (name === 'createSession') return new Response(leak, { status: 400 })
      return name === 'instance' ? failWith(500, { error: leak }) : undefined
    }
    const all = await rows(await publish({ content: ['x'] }, ['bluesky', 'pleroma']))
    assert.deepEqual([all.bluesky!.last_error, all.pleroma!.last_error], ['Bluesky createSession: HTTP 400', 'Pleroma instance: HTTP 500'])
    // 続けて afterEach で、すべての出力を確かめる
  })

  test('1回の Cron で処理する件数を抑え、残りは次に回す', async () => {
    sns.intercept = (name) => (name === 'instance' ? failWith(503) : undefined)
    for (let i = 0; i < 4; i++) await publish({ content: [`${i}`] }, ['pleroma'])
    sns.intercept = () => undefined
    await retryNow()
    assert.equal(sns.statuses.length, 3)
    await cron()
    assert.equal(sns.statuses.length, 4)
  })

  test('一方の配信先が滞っていても、他方の配信を遅らせない', async () => {
    sns.intercept = (name) => (name === 'createSession' || name === 'instance' ? failWith(503) : undefined)
    for (let i = 0; i < 4; i++) await publish({ content: [`${i}`] }, ['bluesky'])
    await publish({ content: ['pleroma'] }, ['pleroma'])
    sns.intercept = (name) => (name === 'createSession' ? failWith(503) : undefined)
    await pub.db.prepare(`UPDATE deliveries SET next_attempt_at = CASE target WHEN 'bluesky' THEN 0 ELSE 1 END`).run()
    await cron()
    assert.equal(sns.statuses.length, 1)
  })

  test('Cron は、受け付けた直後の行を waitUntil に任せる', async () => {
    let finish = () => {}
    network.respond(async (url, init) => {
      if (new URL(url).hostname !== 'example.com') return sns.handle(url, init)
      await new Promise<void>((resolve) => (finish = resolve))
      return new Response('<title>後から取得した題</title>', { headers: { 'Content-Type': 'text/html' } })
    })
    const url = await pub.created({ 'bookmark-of': ['https://example.com/slow'], 'mp-syndicate-to': ['pleroma'] })
    await eventually(async () => network.requests, (requests) => requests.length > 0)
    await cron()
    assert.equal((await rows(url)).pleroma!.attempts, 0)
    finish()
    await settled(url)
    assert.equal(sns.last('statuses').json.status, '後から取得した題 https://example.com/slow')
  })

  test('waitUntil が始まらなかった行は、1分たてば Cron が送る', async () => {
    await pub.db.prepare('CREATE TRIGGER pause BEFORE UPDATE ON deliveries BEGIN SELECT RAISE(IGNORE); END').run()
    const url = await pub.created({ content: ['x'], 'mp-syndicate-to': ['pleroma'] })
    await new Promise((resolve) => setTimeout(resolve, 200))
    await pub.db.prepare('DROP TRIGGER pause').run()
    await cron()
    assert.equal((await rows(url)).pleroma!.attempts, 0)
    await pub.db.prepare('UPDATE deliveries SET updated_at = updated_at - 61000').run()
    await cron()
    assert.equal((await rows(url)).pleroma!.status, 'succeeded')
  })

  test('RSS で見つけた記事を同じ回に送り、ほかの配信をした回は次の回に送る', async () => {
    const feed = (...slugs: string[]) =>
      sns.pages.set('https://chroju.dev/feed.xml', () =>
        new Response(slugs.map((slug, i) => `<item><title>${slug}</title><link>https://chroju.dev/blog/${slug}</link><pubDate>${new Date(Date.UTC(2026, 0, slugs.length - i)).toUTCString()}</pubDate></item>`).join('')))
    const statuses = async () =>
      (await pub.db.prepare(`SELECT title || ' ' || target || ' ' || status AS s FROM deliveries JOIN announcements a ON a.id = source_id ORDER BY s`).all<{ s: string }>()).results.map(({ s }) => s)
    feed('a')
    await cron()
    assert.deepEqual(await statuses(), [])
    feed('b', 'a')
    await cron()
    assert.deepEqual(await statuses(), ['b bluesky succeeded', 'b pleroma succeeded'])

    sns.intercept = (name) => (name === 'putRecord' ? failWith(503) : undefined)
    await publish({ content: ['再試行になる投稿'] }, ['bluesky'])
    sns.intercept = () => undefined
    feed('c', 'b', 'a')
    await retryNow()
    assert.deepEqual((await statuses()).slice(2), ['c bluesky pending', 'c pleroma pending'])
    await pub.db.prepare('UPDATE deliveries SET updated_at = 0').run()
    await cron()
    assert.deepEqual((await statuses()).slice(2), ['c bluesky succeeded', 'c pleroma succeeded'])
  })

  test('更新通知を「書きました」、タイトル、URL で送る', async () => {
    const url = 'https://chroju.dev/blog/a'
    const response = await pub.postJson('/pub/announce', { url, title: '記事', summary: '概要' })
    const { id } = (await response.json()) as { id: string }
    const all = await settled(id)
    assert.deepEqual([all.bluesky!.status, all.pleroma!.status], ['succeeded', 'succeeded'])
    assert.equal(sns.statuses[0].content.replaceAll('<br/>', '\n').replace(/<[^>]+>/g, ''), `書きました\n\n記事 ${url}`)
    const record = sns.records.get(all.bluesky!.remote_key)
    assert.equal(record.text, '書きました\n\n記事 chroju.dev/blog/a')
    assert.deepEqual(record.embed, { $type: 'app.bsky.embed.external', external: { uri: url, title: '記事', description: '概要' } })
  })
})

describe('Bluesky', () => {
  test('リンクカードと facet を付ける', async () => {
    const link = 'https://example.com/a'
    const cite = { type: ['h-cite'], properties: { name: ['題'], url: [link] } }
    const { bluesky } = await rows(await publish({ content: ['感想'], 'bookmark-of': [cite] }, ['bluesky']))
    const record = sns.records.get(bluesky!.remote_key)
    assert.equal(record.text, '感想\n\n題 example.com/a')
    assert.deepEqual(record.facets, [{ index: { byteStart: 12, byteEnd: 25 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: link }] }])
    assert.deepEqual(record.embed, { $type: 'app.bsky.embed.external', external: { uri: link, title: '題', description: '' } })
    assert.equal(sns.last('putRecord').json.swapRecord, null)
  })

  describe('リンク先の説明文と画像', () => {
    const link = 'https://example.com/article'
    const image = 'https://cdn.example.com/og.png'
    const cite = { type: ['h-cite'], properties: { name: ['題'], url: [link] } }
    const html = (body: string) => () => new Response(body, { headers: { 'Content-Type': 'text/html' } })
    const ogp = (src = image) => html(`<head><meta property="og:description" content="説明"><meta property="og:image" content="${src}"></head>`)
    const png = (size: number) => () => new Response(noisePng(size), { headers: { 'Content-Type': 'image/png' } })
    const cardOf = async (url: string) => {
      const row = (await rows(url)).bluesky!
      assert.equal(row.status, 'succeeded', row.last_error ?? '')
      return sns.records.get(row.remote_key).embed.external
    }

    test('カードに入れ、画像は縮小して送る', async () => {
      sns.pages.set(link, ogp()).set(image, png(1600))
      const { thumb, ...card } = await cardOf(await publish({ 'bookmark-of': [cite] }, ['bluesky']))
      assert.deepEqual(card, { uri: link, title: '題', description: '説明' })
      assert.equal(thumb.mimeType, 'image/webp')
      const { body } = sns.last('uploadBlob')
      assert.equal(body.toString('latin1', 8, 12), 'WEBP')
      assert.ok(body.length <= 1_000_000)
      assert.deepEqual(sns.fetched, [link, image])
    })

    test('本文に URL を書いただけの投稿では、タイトルもリンク先から補う', async () => {
      sns.pages.set(link, html(`<title>記事の題</title><meta name="description" content="説明"><meta property="og:image" content="${image}">`)).set(image, png(8))
      const url = await publish({ content: [`これ見て ${link}`] }, ['bluesky'])
      const { thumb, ...card } = await cardOf(url)
      assert.deepEqual([card, thumb.mimeType], [{ uri: link, title: '記事の題', description: '説明' }, 'image/webp'])
      assert.equal(sns.records.get((await rows(url)).bluesky!.remote_key).text, 'これ見て example.com/article')
    })

    test('写真があれば、本文に URL があっても写真を付ける', async () => {
      sns.pages.set(link, ogp())
      const url = await publish({ content: [`散歩 ${link}`], photo: [await upload(8)] }, ['bluesky'])
      assert.equal(sns.records.get((await rows(url)).bluesky!.remote_key).embed.$type, 'app.bsky.embed.images')
      assert.deepEqual(sns.fetched, [])
    })

    test('更新通知では、指定された概要を優先する', async () => {
      const url = 'https://chroju.dev/blog/ogp'
      sns.pages.set(url, ogp()).set(image, png(8))
      const { id } = (await (await pub.postJson('/pub/announce', { url, title: '記事', summary: '概要', targets: ['bluesky'] })).json()) as { id: string }
      await settled(id)
      const { description, thumb } = await cardOf(id)
      assert.deepEqual([description, thumb.mimeType], ['概要', 'image/webp'])
    })

    const unusable: Record<string, () => Response> = {
      '画像がない': () => new Response('', { status: 404 }),
      '画像ではない': () => new Response('<svg/>', { headers: { 'Content-Type': 'image/png' } }),
      '壊れている': () => new Response('\x89PNG\r\n\x1a\n壊れた', { headers: { 'Content-Type': 'image/png' } }),
      '大きすぎる': () => new Response(new Uint8Array(10_000_001).fill(0xff)),
      '内部のホストへ転送される': () => new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/' } }),
    }
    for (const [name, respond] of Object.entries(unusable)) {
      test(`${name}なら、画像なしで送る`, async () => {
        sns.pages.set(link, ogp()).set(image, respond)
        const card = await cardOf(await publish({ 'bookmark-of': [cite] }, ['bluesky']))
        assert.deepEqual(card, { uri: link, title: '題', description: '説明' })
        assert.deepEqual(sns.fetched, [link, image])
      })
    }

    test('内部のホストの画像は取得しない', async () => {
      sns.pages.set(link, ogp('http://localhost/x.png'))
      assert.equal((await cardOf(await publish({ 'bookmark-of': [cite] }, ['bluesky']))).thumb, undefined)
      assert.deepEqual(sns.fetched, [link])
    })

    test('画像のアップロードに失敗しても、画像なしで送る', async () => {
      sns.pages.set(link, ogp()).set(image, png(8))
      sns.intercept = (name) => (name === 'uploadBlob' ? failWith(400) : undefined)
      assert.equal((await cardOf(await publish({ 'bookmark-of': [cite] }, ['bluesky']))).thumb, undefined)
    })

    test('再試行では、ページを取得し直さず同じ説明文を使う', async () => {
      sns.pages.set(link, ogp()).set(image, png(8))
      sns.intercept = (name) => (name === 'putRecord' ? failWith(503) : undefined)
      const url = await publish({ 'bookmark-of': [cite] }, ['bluesky'])
      sns.intercept = () => undefined
      sns.pages.set(link, html('<meta name="description" content="別の説明">'))
      await retryNow()
      const { description, thumb } = await cardOf(url)
      assert.deepEqual([description, thumb.mimeType], ['説明', 'image/webp'])
      // Cron が確認するブログの RSS は除く
      assert.deepEqual(sns.fetched.filter((url) => !/feed\.xml$|\/rss$/.test(url)), [link, image, image])
    })
  })

  describe('アダプターだけを動かす', () => {
    const link = 'https://example.com/article'
    const external = { uri: link, title: '題', description: '説明' }
    const record = { $type: 'app.bsky.feed.post', text: '題', createdAt: new Date().toISOString() }
    const context = (attempts: number, IMAGES?: unknown) =>
      ({
        env: { DB: pub.db, IMAGES, BLUESKY_IDENTIFIER: 'example.test', ...SECRETS },
        delivery: { remoteKey: '3222222222222', attempts, uncertain: false },
        signal: AbortSignal.timeout(20_000),
        confirm: async () => {},
      }) as unknown as DeliveryContext

    test('画像の変換が終わらなくても、時間を残して投稿する', async () => {
      const image = 'https://example.com/og.png'
      sns.pages.set(image, () => new Response(noisePng(8)))
      const stream = new Promise(() => {})
      const stalled = { input: () => ({ transform: () => ({ output: () => stream }) }) }
      const { timeout } = AbortSignal
      AbortSignal.timeout = (ms) => timeout.call(AbortSignal, ms === 8_000 ? 200 : ms)
      const started = performance.now()
      try {
        await adapter.deliver({ record, images: [], card: { external, image } }, context(1, stalled))
      } finally {
        AbortSignal.timeout = timeout
      }
      assert.ok(performance.now() - started < 5_000)
      assert.deepEqual(sns.records.get('3222222222222').embed, { $type: 'app.bsky.embed.external', external })
    })

    test('同時に期限切れになっても、セッションの更新は1回にする', async () => {
      const client = new BlueskyClient(context(1).env, AbortSignal.timeout(20_000))
      await client.did()
      sns.expireAccess()
      const upload = () => client.call('com.atproto.repo.uploadBlob', { method: 'POST', headers: { 'Content-Type': 'image/webp' }, body: 'x' })
      const replies = await Promise.all([upload(), upload(), upload()])
      assert.deepEqual(replies.map(({ status }) => status), [200, 200, 200])
      assert.deepEqual([sns.count('refreshSession'), sns.count('createSession')], [1, 1])
    })

    test('以前の形で保存した送信内容も、そのまま送る', async () => {
      const embed = { $type: 'app.bsky.embed.external', external }
      await adapter.deliver({ record: { ...record, embed }, images: [] }, context(2))
      assert.deepEqual(sns.records.get('3222222222222').embed, embed)
    })

    test('最初の試行が内容の確定前に中断していたら、リンク先を取得せずに送る', async () => {
      const item: SyndicationItem = { kind: 'announcement', url: link, announcement: { id: 'x', url: link, title: '題', summary: null, createdAt: 0 } as never }
      sns.pages.set(link, () => new Response('<meta name="description" content="説明">', { headers: { 'Content-Type': 'text/html' } }))
      const prepare = async (attempts: number) => ((await adapter.prepare(item, context(attempts))) as any).card.external.description
      assert.equal(await prepare(1), '説明')
      assert.equal(await prepare(2), '')
      assert.deepEqual(sns.fetched, [link])
    })
  })

  test('URL のない書籍はパーマリンクを付ける', async () => {
    const url = await publish({ 'read-of': ['本'] }, ['bluesky'])
    const record = sns.records.get((await rows(url)).bluesky!.remote_key)
    assert.match(record.text, /^本 chroju\.dev\/pub\/\w{8}\.\.\.$/)
    assert.equal(record.embed.external.uri, url)
    assert.deepEqual(sns.fetched, [])
  })

  test('内容が一致しない投稿が既にあれば、InvalidSwap を成功とみなす', async () => {
    sns.intercept = (name) => (name === 'createSession' ? failWith(503) : undefined)
    const url = await publish({ content: ['x'] }, ['bluesky'])
    sns.intercept = () => undefined
    const key = (await rows(url)).bluesky!.remote_key
    sns.records.set(key, { text: '別の内容' })
    await retryNow()
    assert.equal((await rows(url)).bluesky!.status, 'succeeded')
    assert.deepEqual(sns.names().slice(-2), ['putRecord', 'getRecord'])
    assert.equal(sns.records.get(key).text, '別の内容')
  })

  test('応答が失われたら結果不明とし、同じ rkey と内容で再試行する', async () => {
    sns.intercept = (name, proceed) => {
      if (name !== 'putRecord') return undefined
      proceed()
      return failWith(502)
    }
    const url = await publish({ content: ['x'] }, ['bluesky'])
    const lost = (await rows(url)).bluesky!
    assert.deepEqual([lost.status, lost.uncertain, sns.records.size], ['pending', 1, 1])
    sns.intercept = () => undefined
    await retryNow()
    const done = (await rows(url)).bluesky!
    assert.deepEqual([done.status, done.remote_key, sns.records.size, sns.count('putRecord')], ['succeeded', lost.remote_key, 1, 1])
  })

  test('届いていなければ、結果不明の後に送り直す', async () => {
    sns.intercept = (name) => (name === 'putRecord' ? failWith(500) : undefined)
    const url = await publish({ content: ['x'] }, ['bluesky'])
    assert.equal((await rows(url)).bluesky!.uncertain, 1)
    const first = sns.last('putRecord').json
    sns.intercept = () => undefined
    await retryNow()
    assert.equal((await rows(url)).bluesky!.status, 'succeeded')
    assert.deepEqual(sns.last('putRecord').json, first)
  })

  test('結果不明の後、投稿がないと確かめてから拒否されたら、届いていないと確定する', async () => {
    sns.intercept = (name) => (name === 'putRecord' ? failWith(500) : undefined)
    const url = await publish({ content: ['x'] }, ['bluesky'])
    sns.intercept = (name) => (name === 'putRecord' ? failWith(400, { error: 'InvalidRequest' }) : undefined)
    await retryNow()
    const row = (await rows(url)).bluesky!
    assert.deepEqual([row.status, row.uncertain], ['failed', 0])
  })

  test('ホスト名のない URL を含む本文も、拒否されずに送れる', async () => {
    const { bluesky } = await rows(await publish({ content: ['https:///foo と https://example.com/'] }, ['bluesky']))
    assert.equal(bluesky!.status, 'succeeded')
    assert.equal(sns.records.get(bluesky!.remote_key).facets.length, 1)
  })

  test('セッションを使い回し、期限が切れたら更新し、更新できなければ作り直す', async () => {
    await publish({ content: ['1'] }, ['bluesky'])
    await publish({ content: ['2'] }, ['bluesky'])
    assert.deepEqual([sns.count('createSession'), sns.count('refreshSession')], [1, 0])
    sns.expireAccess()
    await publish({ content: ['3'] }, ['bluesky'])
    // 更新後のトークンも保存されている
    await publish({ content: ['4'] }, ['bluesky'])
    assert.deepEqual([sns.count('createSession'), sns.count('refreshSession')], [1, 1])
    sns.expireAll()
    await publish({ content: ['5'] }, ['bluesky'])
    assert.deepEqual([sns.count('createSession'), sns.count('refreshSession'), sns.records.size], [2, 2, 5])
  })

  test('画像を代替テキストと縦横比とともに送る', async () => {
    const [first, second] = [await upload(8), await upload(16)]
    const cite = { type: ['h-cite'], properties: { name: ['題'], url: ['https://example.com/'] } }
    const photo = [{ value: first, alt: '一枚目' }, second]
    const url = await publish({ content: ['散歩'], photo, 'bookmark-of': [cite] }, ['bluesky'])
    const { embed } = sns.records.get((await rows(url)).bluesky!.remote_key)
    assert.equal(embed.$type, 'app.bsky.embed.images')
    assert.deepEqual(
      embed.images.map(({ alt, aspectRatio, image }: any) => [alt, aspectRatio, image.mimeType]),
      [
        ['一枚目', { width: 8, height: 8 }, 'image/webp'],
        ['', { width: 16, height: 16 }, 'image/webp'],
      ]
    )
  })

  test('5枚目以降と外部の画像は送らず、パーマリンクを付ける', async () => {
    const image = await upload(8)
    const url = await publish({ content: ['散歩'], photo: [...Array(5).fill(image), 'https://example.com/x.jpg'] }, ['bluesky', 'pleroma'])
    const all = await rows(url)
    const record = sns.records.get(all.bluesky!.remote_key)
    assert.deepEqual([record.embed.images.length, record.text], [4, `散歩\n${url.slice('https://'.length, -5)}...`])
    assert.equal(sns.last('statuses').json.media_ids.length, 4)
  })

  test('2 MB を超える画像は縮小して送る', async () => {
    const image = await upload(2048)
    const size = await pub.db.prepare('SELECT size FROM media WHERE id = ?').bind(idOf(image)).first<number>('size')
    assert.ok(size! > 2_000_000, `${size}`)
    const url = await publish({ photo: [image] }, ['bluesky'])
    assert.equal((await rows(url)).bluesky!.status, 'succeeded')
    const { body } = sns.last('uploadBlob')
    assert.ok(body.length <= 2_000_000)
    assert.equal(body.subarray(8, 12).toString(), 'WEBP')
  })

  test('画像のアップロードの失敗は、結果不明にしない', async () => {
    const image = await upload(8)
    sns.intercept = (name) => (name === 'uploadBlob' ? failWith(503) : undefined)
    const { bluesky } = await rows(await publish({ photo: [image] }, ['bluesky']))
    assert.deepEqual([bluesky!.status, bluesky!.uncertain, bluesky!.last_error], ['pending', 0, 'Bluesky uploadBlob: HTTP 503'])
  })
})

describe('Pleroma', () => {
  const lostResponse = (name: string, proceed: () => Response) => {
    if (name !== 'statuses') return undefined
    proceed()
    return failWith(504)
  }

  test('明確に拒否されたら新しいキーを使う', async () => {
    sns.intercept = (name, _proceed, { headers }) =>
      name === 'statuses' ? sns.withKey(headers.get('Idempotency-Key')!, () => ({ status: 429, body: {} })) : undefined
    const url = await publish({ content: ['x'] }, ['pleroma'])
    const used = sns.last('statuses').headers.get('Idempotency-Key')
    const rejected = (await rows(url)).pleroma!
    assert.deepEqual([rejected.status, rejected.uncertain], ['pending', 0])
    assert.notEqual(rejected.remote_key, used)
    sns.intercept = () => undefined
    await retryNow()
    assert.equal((await rows(url)).pleroma!.status, 'succeeded')
    assert.equal(sns.last('statuses').headers.get('Idempotency-Key'), rejected.remote_key)
  })

  test('結果不明で投稿が見つからなければ、同じキーで送り直す', async () => {
    sns.intercept = (name) => (name === 'statuses' ? failWith(502) : undefined)
    const url = await publish({ content: ['x'] }, ['pleroma'])
    const lost = (await rows(url)).pleroma!
    assert.deepEqual([lost.status, lost.uncertain], ['pending', 1])
    sns.intercept = () => undefined
    await retryNow()
    const done = (await rows(url)).pleroma!
    assert.deepEqual([done.status, done.remote_key, done.remote_id], ['succeeded', lost.remote_key, '1'])
    assert.deepEqual([sns.count('statuses'), sns.statuses.length, sns.count('timeline')], [2, 1, 1])
    assert.equal(sns.last('statuses').headers.get('Idempotency-Key'), lost.remote_key)
  })

  test('応答がないまま時間切れになったら、結果不明として同じキーを使う', async () => {
    let release = () => {}
    sns.intercept = async (name, proceed) => {
      if (name !== 'statuses') return undefined
      proceed()
      await new Promise<void>((resolve) => (release = resolve))
      return undefined
    }
    const url = await pub.created({ content: ['x'], 'mp-syndicate-to': ['pleroma'] })
    // 1回の要求の期限は10秒
    await new Promise((resolve) => setTimeout(resolve, 9_000))
    assert.equal((await rows(url)).pleroma!.status, 'delivering')
    const lost = (await settled(url)).pleroma!
    release()
    assert.deepEqual([lost.status, lost.uncertain, lost.last_error], ['pending', 1, 'Pleroma statuses: タイムアウトしました'])
    sns.intercept = () => undefined
    await retryNow()
    const done = (await rows(url)).pleroma!
    assert.deepEqual([done.status, done.remote_key, sns.statuses.length], ['succeeded', lost.remote_key, 1])
  })

  test('処理中（409）は結果不明として同じキーで再試行する', async () => {
    let key = ''
    sns.intercept = (name, _proceed, { headers }) => {
      if (name !== 'statuses') return undefined
      key = headers.get('Idempotency-Key')!
      sns.startRequest(key)
      return failWith(504)
    }
    const url = await publish({ content: ['x'] }, ['pleroma'])
    sns.intercept = () => undefined
    await retryNow()
    const row = (await rows(url)).pleroma!
    assert.deepEqual([row.status, row.uncertain, row.remote_key, row.last_error], ['pending', 1, key, 'Pleroma statuses: HTTP 409'])
  })

  test('送信前の失敗では、以前の結果不明とキーを保つ', async () => {
    const image = await upload(8)
    sns.intercept = (name) => (name === 'statuses' ? failWith(502) : undefined)
    const url = await publish({ content: ['x'], photo: [image] }, ['pleroma'])
    const { remote_key } = (await rows(url)).pleroma!
    sns.intercept = (name) => (name === 'media' ? failWith(503) : undefined)
    await retryNow()
    const row = (await rows(url)).pleroma!
    assert.deepEqual([row.status, row.uncertain, row.remote_key], ['pending', 1, remote_key])
  })

  test('記憶された 5xx が返ったらキーを変え、投稿の有無を照合する', async () => {
    // 投稿は作られたが、応答の生成に失敗した場合
    sns.intercept = (name, _proceed, { headers, json }) =>
      name === 'statuses'
        ? sns.withKey(headers.get('Idempotency-Key')!, () => {
            sns.post(json)
            return { status: 500, body: {} }
          })
        : name === 'timeline' && sns.count('timeline') === 1
          ? Response.json([]) // 一覧への反映が遅れた場合
          : undefined
    const url = await publish({ content: ['x'] }, ['pleroma'])
    const first = (await rows(url)).pleroma!
    await retryNow()
    const second = (await rows(url)).pleroma!
    assert.deepEqual([second.status, second.uncertain], ['pending', 1])
    assert.notEqual(second.remote_key, first.remote_key)
    await retryNow()
    assert.deepEqual([(await rows(url)).pleroma!.status, sns.statuses.length, sns.count('statuses')], ['succeeded', 1, 2])
  })

  describe('結果不明の後の照合', () => {
    const content = ['改行と\n記号 <b> & "引用"\nhttps://example.com/?a=1&b=2']
    async function lost(delivered: boolean): Promise<string> {
      sns.intercept = (name, proceed) => (delivered || name !== 'statuses' ? lostResponse(name, proceed) : failWith(502))
      const url = await publish({ content }, ['pleroma'])
      sns.intercept = () => undefined
      sns.restartPleroma()
      await age(5.1 * HOUR)
      for (const status of sns.statuses) status.created_at = new Date(Date.now() - 5.1 * HOUR).toISOString()
      return url
    }

    test('届いていれば、自分の投稿から見つけて送り直さない', async () => {
      const url = await lost(true)
      sns.post({ status: '別の投稿' })
      await retryNow()
      const row = (await rows(url)).pleroma!
      assert.deepEqual([row.status, row.remote_id, row.uncertain], ['succeeded', '1', 0])
      assert.equal(sns.count('statuses'), 1)
    })

    test('届いていなければ送る。最初の試行より前の同じ文面は別の投稿とみなす', async () => {
      const url = await lost(false)
      sns.post({ status: content[0] }, Date.now() - 6 * HOUR)
      await retryNow()
      const row = (await rows(url)).pleroma!
      assert.deepEqual([row.status, row.remote_id, sns.count('timeline')], ['succeeded', '2', 1])
    })

    test('直後に Pleroma が再起動しても重複しない', async () => {
      sns.intercept = lostResponse
      const url = await publish({ content: ['x'] }, ['pleroma'])
      sns.intercept = () => undefined
      sns.restartPleroma()
      await retryNow()
      assert.deepEqual([(await rows(url)).pleroma!.status, sns.statuses.length], ['succeeded', 1])
    })

    /** 応答を失わせたまま配信する */
    async function publishLost(properties: Record<string, unknown[]>, delivered: boolean): Promise<string> {
      sns.intercept = (name, proceed) => (name !== 'statuses' ? undefined : delivered ? lostResponse(name, proceed) : failWith(502))
      const url = await publish(properties, ['pleroma'])
      sns.intercept = () => undefined
      return url
    }

    test('ほかの配信のものとして記録した投稿は、同じ文面でも選ばない', async () => {
      const url = await publishLost({ content: ['おはよう'] }, false)
      const other = await publish({ content: ['おはよう'] }, ['pleroma'])
      await retryNow()
      assert.deepEqual([(await rows(other)).pleroma!.remote_id, (await rows(url)).pleroma!.remote_id, sns.statuses.length], ['1', '2', 2])
    })

    test('代替テキストが違う画像は別の投稿とみなす', async () => {
      const image = await upload(8)
      const url = await publishLost({ photo: [{ value: image, alt: '猫' }] }, false)
      sns.post({ status: '', media_ids: ['x'] })
      sns.statuses[0].media_attachments[0].description = '犬'
      await retryNow()
      assert.deepEqual([(await rows(url)).pleroma!.remote_id, sns.statuses[1].media_attachments[0].description], ['2', '猫'])
    })

    test('代替テキストが同じ画像は見つける', async () => {
      const image = await upload(8)
      const url = await publishLost({ photo: [{ value: image, alt: '猫 と\n犬' }] }, true)
      await retryNow()
      assert.deepEqual([(await rows(url)).pleroma!.remote_id, sns.statuses.length], ['1', 1])
    })

    const unconfirmed = async (url: string) => {
      const row = (await rows(url)).pleroma!
      assert.deepEqual([row.status, row.uncertain, row.remote_url, row.last_error], ['failed', 1, null, 'Pleroma に投稿済みかどうかを確認できませんでした'])
    }

    test('見分ける手がかりのない画像だけの投稿は、成功とみなさない', async () => {
      const image = await upload(8)
      const url = await publishLost({ photo: [image] }, true)
      await retryNow()
      await unconfirmed(url)
      assert.equal(sns.count('statuses'), 1)
    })

    test('同じ内容の候補が複数あれば、成功とみなさない', async () => {
      const url = await publishLost({ content: ['x'] }, true)
      sns.post({ status: 'x' })
      await retryNow()
      await unconfirmed(url)
      assert.equal(sns.count('statuses'), 1)
    })

    test('同じ内容で届いたか分からない配信がほかにあれば、成功とみなさない', async () => {
      const image = await upload(8)
      const lost = await publishLost({ content: ['散歩'], photo: [image] }, false)
      const delivered = await publishLost({ content: ['散歩'], photo: [image] }, true)
      await retryNow()
      await unconfirmed(lost)
      await unconfirmed(delivered)
      assert.equal(sns.count('statuses'), 2)
    })

    test('最初の試行の少し前に作られた投稿は選ばない', async () => {
      sns.post({ status: 'x' }, Date.now() - 30_000)
      const url = await publishLost({ content: ['x'] }, false)
      await retryNow()
      assert.equal((await rows(url)).pleroma!.remote_id, '2')
    })

    test('結果不明の後、記憶された拒否が返ったら、届いていないと確定する', async () => {
      const url = await publishLost({ content: ['x'] }, false)
      const key = (await rows(url)).pleroma!.remote_key
      sns.withKey(key, () => ({ status: 422, body: {} }))
      await retryNow()
      const row = (await rows(url)).pleroma!
      assert.deepEqual([row.status, row.uncertain], ['failed', 0])
      assert.notEqual(row.remote_key, key)
    })

    test('結果不明の後、記憶でない拒否が返っても、結果不明のままにする', async () => {
      const url = await publishLost({ content: ['x'] }, false)
      sns.intercept = (name) => (name === 'statuses' ? failWith(422) : undefined)
      await retryNow()
      const row = (await rows(url)).pleroma!
      assert.deepEqual([row.status, row.uncertain], ['failed', 1])
    })

    test('確認できなければ送らない', async () => {
      const url = await lost(true)
      sns.intercept = (name) => (name === 'timeline' ? failWith(403) : undefined)
      await retryNow()
      const row = (await rows(url)).pleroma!
      assert.deepEqual([row.status, row.uncertain, sns.count('statuses')], ['failed', 1, 1])
      // 以降の投稿が多く、最初の試行の時刻までさかのぼれない場合
      sns.intercept = () => undefined
      for (let i = 0; i < 130; i++) sns.post({ status: `${i}` })
      await pub.db.prepare(`UPDATE deliveries SET status = 'pending', attempts = 1`).run()
      await retryNow()
      assert.equal((await rows(url)).pleroma!.last_error, 'Pleroma に投稿済みかどうかを確認できませんでした')
      assert.equal(sns.count('statuses'), 1)
    })
  })

  test('インスタンスの上限で切り詰める', async () => {
    sns.instance = { configuration: { statuses: { max_characters: 50, max_media_attachments: 1 } } }
    const image = await upload(8)
    const url = await publish({ content: ['あ'.repeat(100)], photo: [image, image] }, ['pleroma'])
    const { json } = sns.last('statuses')
    assert.equal(json.status, `${'あ'.repeat(50 - 2 - url.length)}…\n${url}`)
    assert.equal(json.media_ids.length, 1)
  })

  test('画像を代替テキストとともに送り、処理が終わるのを待つ', async () => {
    const image = await upload(8)
    sns.intercept = (name, proceed) => (name === 'media' ? new Response(proceed().body, { status: 202 }) : undefined)
    const url = await publish({ content: ['x'], photo: [{ value: image, alt: '猫の写真' }] }, ['pleroma'])
    assert.equal((await rows(url)).pleroma!.status, 'succeeded')
    const { body, headers } = sns.last('media')
    const form = await new Response(new Uint8Array(body), { headers: { 'Content-Type': headers.get('Content-Type')! } }).formData()
    assert.equal(form.get('description'), '猫の写真')
    assert.equal((form.get('file') as File).type, 'image/webp')
    assert.equal(sns.count('mediaStatus'), 1)
    assert.deepEqual(sns.last('statuses').json.media_ids, ['m1'])
  })
})

/** Worker を通さずに呼び、時刻や D1 の失敗を細かく制御する */
describe('行の確保と記録', () => {
  /** 再試行待ちの行を1つ作る */
  async function pendingRow(): Promise<{ url: string; id: string }> {
    sns.intercept = (name) => (name === 'instance' ? failWith(503) : undefined)
    const url = await publish({ content: ['x'] }, ['pleroma'])
    sns.intercept = () => undefined
    await pub.db.prepare('UPDATE deliveries SET next_attempt_at = 0').run()
    return { url, id: (await rows(url)).pleroma!.id }
  }
  const localEnv = (db: D1Database = pub.db) =>
    ({ BASE_URL: 'https://chroju.dev', DB: db, PLEROMA_BASE_URL: 'https://pleroma.example', ...SECRETS }) as unknown as Env

  test('同時に確保しても1つだけが成功する', async () => {
    const { url, id } = await pendingRow()
    const now = Date.now()
    const claims = await Promise.all(Array.from({ length: 5 }, (_, i) => claimDelivery(pub.db, id, now + i)))
    assert.equal(claims.filter((claim) => claim !== null).length, 1)
    assert.equal((await rows(url)).pleroma!.attempts, 2)
    assert.equal(await pub.count('delivery_attempts'), 2)
  })

  test('掃除の後に削除された投稿の行は確保しない', async () => {
    const { id } = await pendingRow()
    await pub.db.prepare('UPDATE posts SET deleted_at = 1').run()
    assert.equal(await claimDelivery(pub.db, id, Date.now()), null)
  })

  test('リースを失った処理は、後の処理の内容と状態を上書きしない', async () => {
    const { url, id } = await pendingRow()
    const stale = (await claimDelivery(pub.db, id, Date.now()))!
    await expireLease()
    const current = (await claimDelivery(pub.db, id, Date.now() + 1))!
    assert.equal(await savePayload(pub.db, stale, { status: '古い' }), false)
    const failure = { error: 'x', outcome: 'failed', uncertain: false, rotateKey: true, nextAttemptAt: null } as const
    await recordFailure(pub.db, stale, failure, Date.now())
    await recordCanceled(pub.db, stale, Date.now())
    const row = (await rows(url)).pleroma!
    assert.deepEqual([row.status, row.payload, row.uncertain, row.remote_key], ['delivering', null, 1, current.delivery.remoteKey])
    assert.equal(await savePayload(pub.db, current, { status: '新しい' }), true)
  })

  test('期限の古い順に選ぶ', async () => {
    const ids = []
    for (let i = 0; i < 3; i++) ids.push((await pendingRow()).id)
    for (const [i, due] of [30, 10, 20].entries()) await pub.db.prepare('UPDATE deliveries SET next_attempt_at = ? WHERE id = ?').bind(due, ids[i]).run()
    const due = await sweepDue(pub.db, { now: Date.now(), limit: 2 })
    assert.deepEqual(due.map(({ id }) => id), [ids[1], ids[2]])
  })

  test('投稿できたことの記録に失敗したら、記録だけをやり直す', async () => {
    const { url, id } = await pendingRow()
    let failures = 2
    const db = new Proxy(pub.db, {
      get(target, key) {
        if (key !== 'prepare') return typeof target[key as 'batch'] === 'function' ? target[key as 'batch'].bind(target) : undefined
        return (sql: string) => {
          if (sql.includes(`SET status = 'succeeded'`) && failures-- > 0) throw new Error('D1_ERROR')
          return target.prepare(sql)
        }
      },
    })
    await processDeliveries(localEnv(db), [id])
    assert.deepEqual([(await rows(url)).pleroma!.status, sns.count('statuses'), failures], ['succeeded', 1, -1])
  })

  test('応答のない要求が続いても、1回の試行は20秒で終える', async () => {
    const { url, id } = await pendingRow()
    const { timeout } = AbortSignal
    const { fetch } = globalThis
    const limits: number[] = []
    // 試行全体の期限だけを早める。要求ごとの期限には掛からない
    AbortSignal.timeout = (ms) => {
      limits.push(ms)
      return timeout.call(AbortSignal, ms === 20_000 ? 50 : ms)
    }
    globalThis.fetch = (_input, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))
    const started = performance.now()
    try {
      await processDeliveries(localEnv(), [id])
    } finally {
      AbortSignal.timeout = timeout
      globalThis.fetch = fetch
    }
    assert.ok(limits.includes(20_000))
    assert.ok(performance.now() - started < 5_000)
    assert.equal((await rows(url)).pleroma!.last_error, 'Pleroma instance: タイムアウトしました')
  })
})
