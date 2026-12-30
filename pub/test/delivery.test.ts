import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { deflateSync, crc32 } from 'node:zlib'
import { randomBytes } from 'node:crypto'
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

  test('更新通知をタイトルと URL で送る', async () => {
    const url = 'https://chroju.dev/blog/a'
    const response = await pub.postJson('/pub/announce', { url, title: '記事', summary: '概要' })
    const { id } = (await response.json()) as { id: string }
    const all = await settled(id)
    assert.deepEqual([all.bluesky!.status, all.pleroma!.status], ['succeeded', 'succeeded'])
    assert.equal(sns.statuses[0].content.replace(/<br\/>/, '\n').replace(/<[^>]+>/g, ''), `記事\n${url}`)
    const record = sns.records.get(all.bluesky!.remote_key)
    assert.equal(record.text, `記事\n${url}`)
    assert.deepEqual(record.embed, { $type: 'app.bsky.embed.external', external: { uri: url, title: '記事', description: '概要' } })
  })
})

describe('Bluesky', () => {
  test('リンクカードと facet を付ける', async () => {
    const link = 'https://example.com/a'
    const cite = { type: ['h-cite'], properties: { name: ['題'], url: [link] } }
    const { bluesky } = await rows(await publish({ content: ['感想'], 'bookmark-of': [cite] }, ['bluesky']))
    const record = sns.records.get(bluesky!.remote_key)
    assert.equal(record.text, `感想\n\n題\n${link}`)
    assert.deepEqual(record.facets, [{ index: { byteStart: 12, byteEnd: 33 }, features: [{ $type: 'app.bsky.richtext.facet#link', uri: link }] }])
    assert.deepEqual(record.embed, { $type: 'app.bsky.embed.external', external: { uri: link, title: '題', description: '' } })
    assert.equal(sns.last('putRecord').json.swapRecord, null)
  })

  test('URL のない書籍はパーマリンクを付ける', async () => {
    const url = await publish({ 'read-of': ['本'] }, ['bluesky'])
    const record = sns.records.get((await rows(url)).bluesky!.remote_key)
    assert.equal(record.text, `本\n${url}`)
    assert.equal(record.embed.external.uri, url)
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
    assert.deepEqual([record.embed.images.length, record.text], [4, `散歩\n${url}`])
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

  test('結果不明の後は同じキーを使い、照合せずに送り直す', async () => {
    sns.intercept = lostResponse
    const url = await publish({ content: ['x'] }, ['pleroma'])
    const lost = (await rows(url)).pleroma!
    assert.deepEqual([lost.status, lost.uncertain], ['pending', 1])
    sns.intercept = () => undefined
    await retryNow()
    const done = (await rows(url)).pleroma!
    assert.deepEqual([done.status, done.remote_key, done.remote_id], ['succeeded', lost.remote_key, '1'])
    assert.deepEqual([sns.count('statuses'), sns.statuses.length, sns.count('timeline')], [2, 1, 0])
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
    sns.intercept = (name) => (name === 'statuses' ? failWith(409) : undefined)
    const url = await publish({ content: ['x'] }, ['pleroma'])
    const row = (await rows(url)).pleroma!
    assert.deepEqual([row.status, row.uncertain, row.remote_key], ['pending', 1, sns.last('statuses').headers.get('Idempotency-Key')])
  })

  test('送信前の失敗では、以前の結果不明とキーを保つ', async () => {
    const image = await upload(8)
    sns.intercept = lostResponse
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
        : undefined
    const url = await publish({ content: ['x'] }, ['pleroma'])
    const first = (await rows(url)).pleroma!
    await retryNow()
    const second = (await rows(url)).pleroma!
    assert.deepEqual([second.status, second.uncertain], ['pending', 1])
    assert.notEqual(second.remote_key, first.remote_key)
    await age(HOUR)
    await retryNow()
    assert.deepEqual([(await rows(url)).pleroma!.status, sns.statuses.length, sns.count('statuses')], ['succeeded', 1, 2])
  })

  describe('結果不明のまま5時間を超えた場合', () => {
    const content = ['改行と\n記号 <b> & "引用"\nhttps://example.com/?a=1&b=2']
    async function lost(delivered: boolean): Promise<string> {
      sns.intercept = (name, proceed) => (delivered || name !== 'statuses' ? lostResponse(name, proceed) : failWith(502))
      const url = await publish({ content }, ['pleroma'])
      sns.intercept = () => undefined
      sns.forgetIdempotency()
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

    test('確認できなければ送らない', async () => {
      const url = await lost(true)
      sns.intercept = (name) => (name === 'timeline' ? failWith(403) : undefined)
      await retryNow()
      const row = (await rows(url)).pleroma!
      assert.deepEqual([row.status, row.uncertain, sns.count('statuses')], ['failed', 1, 1])
      // 以降の投稿が多く、最初の試行の時刻までさかのぼれない場合
      sns.intercept = () => undefined
      for (let i = 0; i < 130; i++) sns.post({ status: `${i}` })
      await pub.db.prepare(`UPDATE deliveries SET status = 'pending', attempts = 0`).run()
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
