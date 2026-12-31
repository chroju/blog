import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { parseItems } from '../src/feeds.ts'
import { mockNetwork, startPub } from './helper.ts'

const BLOG = 'https://chroju.dev/feed.xml'
const HATENA = 'https://chroju.hatenablog.jp/rss'

const network = mockNetwork()
const pub = startPub({ pauseDelivery: true })

interface Entry {
  path: string
  day: number
  title?: string
}
const rss = (origin: string, entries: Entry[]) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>ブログ</title><link>${origin}</link>${entries
    .map(({ path, day, title = path }) => `<item><title>${title}</title><link>${origin}${path}</link><description><![CDATA[<p>本文</p>]]></description><pubDate>${new Date(Date.UTC(2026, 0, day)).toUTCString()}</pubDate></item>`)
    .join('')}</channel></rss>`

let feeds: Record<string, () => Response>
const blog = (entries: Entry[]) => (feeds[BLOG] = () => new Response(rss('https://chroju.dev', entries)))
const hatena = (entries: Entry[]) => (feeds[HATENA] = () => new Response(rss('https://chroju.hatenablog.jp', entries)))
const cron = async () => assert.equal((await pub.worker.scheduled({ cron: '*/15 * * * *' })).outcome, 'ok')
const announced = async () =>
  (await pub.db.prepare('SELECT url, title FROM announcements ORDER BY id').all<{ url: string; title: string }>()).results

const A = { path: '/blog/a', day: 1 }
const B = { path: '/blog/b', day: 2 }
const C = { path: '/blog/c', day: 3 }

beforeEach(async () => {
  await pub.db.batch(['deliveries', 'announcements', 'service_state'].map((table) => pub.db.prepare(`DELETE FROM ${table}`)))
  feeds = {}
  blog([B, A])
  hatena([{ path: '/entry/1', day: 1 }])
  network.respond((url) => feeds[url]?.() ?? new Response('not mocked', { status: 599 }))
})

describe('ブログの RSS の確認', () => {
  test('最初の確認では通知せず、その後に増えた記事だけを1回通知する', async () => {
    await cron()
    assert.deepEqual(await announced(), [])
    blog([{ ...C, title: '新しい &amp; 記事' }, B, A])
    hatena([{ path: '/entry/2', day: 2 }, { path: '/entry/1', day: 1 }])
    await cron()
    await cron()
    assert.deepEqual((await announced()).sort((x, y) => x.url.localeCompare(y.url)), [
      { url: 'https://chroju.dev/blog/c', title: '新しい & 記事' },
      { url: 'https://chroju.hatenablog.jp/entry/2', title: '/entry/2' },
    ])
    const { results } = await pub.db.prepare('SELECT source_type, target, count(*) AS n FROM deliveries GROUP BY target ORDER BY target').all()
    assert.deepEqual(results, [
      { source_type: 'announcement', target: 'bluesky', n: 2 },
      { source_type: 'announcement', target: 'pleroma', n: 2 },
    ])
  })

  test('複数の記事は古い順に通知する', async () => {
    await cron()
    blog([{ path: '/blog/d', day: 4 }, C, B, A])
    await cron()
    assert.deepEqual((await announced()).map(({ title }) => title), ['/blog/c', '/blog/d'])
  })

  test('webhook で通知済みの記事は、重ねて通知しない', async () => {
    await cron()
    await pub.postJson('/pub/announce', { url: 'https://chroju.dev/blog/c', title: '先に通知' })
    blog([C, B, A])
    await cron()
    assert.deepEqual((await announced()).map(({ title }) => title), ['先に通知'])
    assert.equal(await pub.count('deliveries'), 2)
  })

  test('記事の削除で範囲に入ってきた過去の記事や、消えて戻った記事は通知しない', async () => {
    blog([C, B])
    await cron()
    blog([B, A])
    await cron()
    blog([C, B, A])
    await cron()
    assert.deepEqual(await announced(), [])
  })

  test('一度に多くの記事が増えたら、通知せずに確認済みとする', async () => {
    await cron()
    const many = Array.from({ length: 4 }, (_, i) => ({ path: `/new/${i}`, day: 9 - i }))
    blog([...many, B, A])
    await cron()
    assert.deepEqual(await announced(), [])
    blog([{ path: '/new/next', day: 10 }, ...many, B, A])
    await cron()
    assert.deepEqual((await announced()).map(({ title }) => title), ['/new/next'])
  })

  test('長く止めていた間の記事は通知しない', async () => {
    await cron()
    await pub.db.prepare(`UPDATE service_state SET value = json_set(value, '$.checkedAt', ?)`).bind(Date.now() - 8 * 86_400_000).run()
    blog([C, B, A])
    await cron()
    assert.deepEqual(await announced(), [])
    blog([{ path: '/blog/d', day: 4 }, C, B, A])
    await cron()
    assert.deepEqual((await announced()).map(({ title }) => title), ['/blog/d'])
  })

  test('同時に実行しても1回だけ通知する', async () => {
    await cron()
    blog([C, B, A])
    await Promise.all([cron(), cron(), cron()])
    assert.deepEqual((await announced()).map(({ title }) => title), ['/blog/c'])
    assert.equal(await pub.count('deliveries'), 2)
  })

  test('変わっていなければ 304 を受け取り、転送はたどらない', async () => {
    const sent: (string | null)[] = []
    network.respond((url, init) => {
      if (url !== BLOG) return new Response(null, { status: 302, headers: { Location: 'https://example.com/' } })
      sent.push(init.headers.get('If-None-Match'))
      return sent.length === 1 ? new Response(rss('https://chroju.dev', [A]), { headers: { ETag: '"1"' } }) : new Response(null, { status: 304 })
    })
    await cron()
    await cron()
    assert.deepEqual(sent, [null, '"1"'])
    assert.deepEqual([...new Set(network.requests)].sort(), [BLOG, HATENA].sort())
  })

  test('取得や解析に失敗しても、もう一方の通知と確認済みの記録に影響しない', async () => {
    await cron()
    hatena([{ path: '/entry/2', day: 2 }, { path: '/entry/1', day: 1 }])
    for (const broken of [() => new Response('error', { status: 500 }), () => new Response('<html></html>'), () => new Response('')]) {
      feeds[BLOG] = broken
      await cron()
    }
    assert.deepEqual((await announced()).map(({ url }) => url), ['https://chroju.hatenablog.jp/entry/2'])
    blog([C, B, A])
    await cron()
    assert.deepEqual((await announced()).map(({ url }) => url), ['https://chroju.hatenablog.jp/entry/2', 'https://chroju.dev/blog/c'])
  })
})

describe('RSS の解析', () => {
  test('CDATA の中のタグ、名前空間付きの要素、属性を取り違えない', () => {
    const xml = `<rss><channel><title>全体</title><link>https://x.example</link><!-- <item> -->
      <item><title><![CDATA[a &amp; <b>]]></title><description><![CDATA[</item><link>偽</link>]]></description>
      <link>https://x.example/1</link><media:title>別</media:title><pubDate>Thu, 01 Jan 2026 00:00:00 GMT</pubDate></item>
      <item rdf:about="x"><title>a &amp; &lt;b&gt;</title><link>https://x.example/2</link></item></channel></rss>`
    assert.deepEqual(parseItems(xml), [
      { title: 'a &amp; <b>', link: 'https://x.example/1', pubDate: 'Thu, 01 Jan 2026 00:00:00 GMT' },
      { title: 'a & <b>', link: 'https://x.example/2' },
    ])
  })

  test('途中で切れた記事は含めず、20件までにする', () => {
    const item = '<item><title>t</title><link>https://x.example</link></item>'
    assert.equal(parseItems(item + item.slice(0, -3)).length, 1)
    assert.equal(parseItems(`${item}<item><title><![CDATA[t`).length, 1)
    assert.equal(parseItems(item.repeat(30)).length, 20)
  })
})
