import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { TOKEN, assertError, idOf, mockNetwork, startPub } from './helper.ts'

mockNetwork()
const pub = startPub({ pauseDelivery: true })
const announce = async (body: unknown): Promise<{ status: number; body: any }> => {
  const response = await pub.postJson('/pub/announce', body)
  return { status: response.status, body: await response.json() }
}

describe('更新通知', () => {
  test('新規は 202、同じ記事は URL の表記が違っても 200', async () => {
    const first = await announce({ url: 'https://chroju.dev/blog/a', title: '記事' })
    assert.equal(first.status, 202)
    assert.equal(first.body.url, 'https://chroju.dev/blog/a')
    assert.deepEqual(first.body.deliveries.map((d: any) => [d.target, d.status]), [['bluesky', 'pending'], ['pleroma', 'pending']])

    for (const url of [
      'https://chroju.dev/blog/a',
      'https://chroju.dev/blog/a/',
      'http://chroju.dev/blog/a',
      'https://CHROJU.dev/blog/a#section',
      'https://chroju.dev/blog/a?utm_source=rss&utm_medium=feed',
      'https://chroju.dev/blog/a?fbclid=x&gclid=y',
      'https://chroju.dev/blog/a?',
      'https://chroju.dev//blog///a//',
      'https://chroju.dev/%62log/%61',
      'https://chroju.dev/blog/\u200ba',
    ]) {
      const again = await announce({ url, title: '別の題' })
      assert.deepEqual([again.status, again.body.id], [200, first.body.id], url)
      assert.deepEqual(again.body.deliveries, first.body.deliveries)
    }
    assert.equal(await pub.count('announcements'), 1)
    assert.equal(await pub.count('deliveries'), 2)
  })

  test('パーセントエンコーディングの表記の違いを同じ URL とみなす', async () => {
    const urls = ['https://chroju.dev/blog/日本-_.~', 'https://chroju.dev/blog/%e6%97%a5%e6%9c%ac%2d%5F%2e%7e', 'https://chroju.dev/blog/%E6%97%A5%E6%9C%AC-_.~']
    const results = []
    for (const url of urls) results.push(await announce({ url, title: 'x' }))
    assert.deepEqual(results.map((r) => r.status), [202, 200, 200])
    assert.equal(results[0]!.body.url, 'https://chroju.dev/blog/%E6%97%A5%E6%9C%AC-_.~')
    // 予約文字の %2F は / と等価ではなく、.html の有無もサーバー次第なので区別する
    for (const path of ['s/t', 's%2ft', 's/t.html']) {
      assert.equal((await announce({ url: `https://chroju.dev/blog/${path}`, title: 'x' })).status, 202, path)
    }
  })

  test('同時に届いても1件だけ保存する', async () => {
    const before = await pub.count('deliveries')
    const results = await Promise.all(
      Array.from({ length: 4 }, () => announce({ url: 'https://chroju.hatenablog.jp/entry/1', title: 'x' }))
    )
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 202])
    assert.equal(new Set(results.map((r) => r.body.id)).size, 1)
    assert.equal(await pub.count('deliveries'), before + 2)
  })

  test('フォームと targets の指定に対応し、一覧に載せ、RSS には載せない', async () => {
    const body = new URLSearchParams({ access_token: TOKEN, url: 'https://chroju.dev/blog/form', title: 'フォームの記事', targets: 'pleroma' })
    const response = await pub.request('/pub/announce', { method: 'POST', body })
    assert.equal(response.status, 202)
    assert.deepEqual(((await response.json()) as any).deliveries.map((d: any) => d.target), ['pleroma'])
    assert.match(await (await pub.request('/pub')).text(), /フォームの記事/)
    assert.doesNotMatch(await (await pub.request('/pub/feed.xml')).text(), /フォームの記事/)
  })

  test('対象外の URL と不正な入力を拒否する', async () => {
    const before = await pub.count('announcements')
    for (const body of [
      { title: 'x' },
      { url: 'https://chroju.dev/blog/x' },
      { url: 'https://chroju.dev/blog/x', title: ' ' },
      { url: 'https://chroju.dev/blog/x', title: 1 },
      { url: 'https://chroju.dev/blog/x', title: 'x', targets: ['unknown'] },
      { url: 'https://chroju.dev/blog/x', title: 'x', targets: [''] },
      { url: 'https://example.com/', title: 'x' },
      { url: 'https://chroju.dev.example.com/', title: 'x' },
      { url: 'https://chroju.dev:8443/blog/x', title: 'x' },
      { url: 'https://chroju.dev/pub', title: 'x' },
      { url: 'https://chroju.dev/pub/3222222222222', title: 'x' },
      { url: 'https://chroju.dev/%70ub/3222222222222', title: 'x' },
      { url: 'https://chroju.dev/blog/x?token=y', title: 'x' },
      { url: 'https://chroju.dev//pub/3222222222222', title: 'x' },
      { url: 'https://chroju.dev/blog/x', title: 'https://chroju.dev/?token=y' },
      { url: 'https://chroju.dev/blog/x', title: 'x', summary: '下書き https://chroju.dev/?token=y' },
      { url: `https://chroju.dev/blog/${'x'.repeat(2048)}`, title: 'x' },
    ]) {
      await assertError(await pub.postJson('/pub/announce', body), 400)
    }
    assert.equal(await pub.count('announcements'), before)
  })
})

describe('配信状態', () => {
  const list = async (search = ''): Promise<any[]> => {
    const response = await pub.authed(`/pub/deliveries${search}`)
    assert.equal(response.status, 200)
    return ((await response.json()) as any).deliveries
  }
  const retry = (id: string) => pub.authed(`/pub/deliveries/${id}/retry`, { method: 'POST' })

  test('失敗した配信を絞り込み、内容を保って再試行待ちに戻す', async () => {
    const url = await pub.created({ content: ['x'], 'mp-syndicate-to': ['bluesky', 'pleroma'] })
    await pub.db
      .prepare(
        `UPDATE deliveries SET status = 'failed', attempts = 5, payload = '{"a":1}', remote_key = 'k', uncertain = 1, last_error = '理由', next_attempt_at = NULL
         WHERE source_id = ? AND target = 'bluesky'`
      )
      .bind(idOf(url))
      .run()
    const failed = await list('?status=failed')
    assert.equal(failed.length, 1)
    assert.deepEqual([failed[0].source.url, failed[0].target, failed[0].last_error], [url, 'bluesky', '理由'])

    const response = await retry(failed[0].id)
    assert.equal(response.status, 202)
    assert.equal(((await response.json()) as any).status, 'pending')
    const row = await pub.db.prepare('SELECT * FROM deliveries WHERE id = ?').bind(failed[0].id).first()
    assert.deepEqual([row!.status, row!.attempts, row!.payload, row!.remote_key, row!.uncertain], ['pending', 0, '{"a":1}', 'k', 1])
    assert.ok(row!.next_attempt_at)
    await assertError(await retry(failed[0].id), 409, 'conflict')
  })

  test('元の投稿と記事の URL と題を添える', async () => {
    const post = await pub.created({ 'bookmark-of': ['https://example.com/'], name: ['ページの題'], 'mp-syndicate-to': ['bluesky'] })
    const { body } = await announce({ url: 'https://chroju.dev/blog/source', title: '記事の題', targets: ['bluesky'] })
    const [announced, posted] = await list('?limit=2')
    assert.deepEqual(announced.source, { type: 'announcement', id: body.id, url: 'https://chroju.dev/blog/source', title: '記事の題' })
    assert.deepEqual(posted.source, { type: 'post', id: idOf(post), url: post, title: 'ページの題' })
  })

  test('空のボディなら Content-Type があっても再試行できる', async () => {
    const url = await pub.created({ content: ['x'], 'mp-syndicate-to': ['bluesky'] })
    const id = await pub.db.prepare('SELECT id FROM deliveries WHERE source_id = ?').bind(idOf(url)).first<string>('id')
    const send = (init: RequestInit) => pub.request(`/pub/deliveries/${id}/retry`, { method: 'POST', ...init })
    const Authorization = `Bearer ${TOKEN}`
    for (const type of ['application/json', 'application/x-www-form-urlencoded', 'multipart/form-data', 'text/plain']) {
      await pub.db.prepare(`UPDATE deliveries SET status = 'failed' WHERE id = ?`).bind(id).run()
      assert.equal((await send({ headers: { Authorization, 'Content-Type': type } })).status, 202, type)
    }
    await pub.db.prepare(`UPDATE deliveries SET status = 'failed' WHERE id = ?`).bind(id).run()
    await assertError(await send({ headers: { 'Content-Type': 'application/json' } }), 401, 'unauthorized')
    const body = new URLSearchParams({ access_token: TOKEN })
    await assertError(await send({ headers: { Authorization }, body }), 400)
    assert.equal((await send({ body })).status, 202)
  })

  test('削除した投稿の配信は再試行しない', async () => {
    const url = await pub.created({ content: ['x'], 'mp-syndicate-to': ['bluesky'] })
    await pub.db.prepare(`UPDATE deliveries SET status = 'failed' WHERE source_id = ?`).bind(idOf(url)).run()
    await pub.postJson('/pub/micropub', { action: 'delete', url })
    const id = await pub.db.prepare('SELECT id FROM deliveries WHERE source_id = ?').bind(idOf(url)).first<string>('id')
    await assertError(await retry(id!), 409, 'conflict')
  })

  test('ページ送りと不正な指定', async () => {
    const all = await list()
    const [first] = await list('?limit=1')
    assert.equal(first.id, all[0].id)
    assert.equal((await list(`?limit=1&before=${first.id}`))[0].id, all[1].id)
    await assertError(await pub.authed('/pub/deliveries?status=unknown'), 400)
    await assertError(await pub.authed('/pub/deliveries?limit=1000'), 400)
    await assertError(await retry('3222222222222'), 404, 'not_found')
  })
})
