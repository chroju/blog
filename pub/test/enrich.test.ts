import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { extractTitle, fetchTitle } from '../src/enrich.ts'
import { eventually, mockNetwork, startPub } from './helper.ts'

const network = mockNetwork()
const pub = startPub({ pauseDelivery: true })
const page = (body: string | Uint8Array, type = 'text/html; charset=utf-8') =>
  new Response(body as BodyInit, { headers: { 'Content-Type': type } })
const redirect = (to: string) => new Response(null, { status: 302, headers: { Location: to } })
const citeOf = async (url: string) => (await pub.source(url))['bookmark-of']![0].properties
const enriched = (url: string) => eventually(() => citeOf(url), (cite) => cite.name !== undefined)

describe('保存後の補完', () => {
  test('URL だけの対象にタイトルを補い、投稿の URL は変わらない', async () => {
    network.respond(() => page('<head><title>題 &amp; &#x1F600;</title><meta property="og:title" content="OG &lt;b&gt; 題"></head>'))
    const url = await pub.created({ 'bookmark-of': ['https://example.com/a'], content: ['感想'] })
    assert.deepEqual(await enriched(url), { url: ['https://example.com/a'], name: ['OG <b> 題'] })
    assert.deepEqual((await pub.source(url)).content, ['感想'])
    assert.deepEqual(network.requests, ['https://example.com/a'])
  })

  test('Workers の実行環境で Shift_JIS のページを読める', async () => {
    const title = Uint8Array.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]) // 日本語
    const body = Buffer.concat([Buffer.from('<meta charset="Shift_JIS"><title>'), title, Buffer.from('</title></head>')])
    network.respond(() => page(new Uint8Array(body), 'text/html'))
    assert.deepEqual((await enriched(await pub.created({ 'bookmark-of': ['https://example.com/sjis'] }))).name, ['日本語'])
  })

  test('タイトルが指定済みなら取得しない', async () => {
    network.respond(() => page('<title>x</title>'))
    await pub.created({ 'bookmark-of': ['https://example.com/named'], name: ['指定'] })
    await pub.created({ 'read-of': ['本'] })
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.deepEqual(network.requests, [])
  })

  test('取得に失敗しても投稿と配信行に影響しない', async () => {
    network.respond(() => {
      throw new Error('network down')
    })
    const url = await pub.created({ 'bookmark-of': ['https://example.com/down'], 'mp-syndicate-to': ['bluesky'] })
    await eventually(async () => network.requests, (requests) => requests.length > 0)
    assert.deepEqual(await citeOf(url), { url: ['https://example.com/down'] })
    assert.deepEqual(await pub.deliveriesOf(url), [{ target: 'bluesky', status: 'pending' }])
  })

  test('内部のホストへ転送されたら追わない', async () => {
    network.respond((url) => (url === 'https://example.com/evil' ? redirect('http://169.254.169.254/latest/') : page('<title>秘密</title>')))
    pub.server.clearLogs()
    const url = await pub.created({ 'bookmark-of': ['https://example.com/evil'], 'mp-syndicate-to': ['bluesky'] })
    await eventually(async () => pub.server.getLogs(), (logs) => logs.some((log) => log.message.includes('enrich.failed')))
    assert.deepEqual(network.requests, ['https://example.com/evil'])
    // 補完の処理が例外で終わっても、投稿と配信行は残る
    assert.deepEqual(await citeOf(url), { url: ['https://example.com/evil'] })
    assert.deepEqual(await pub.deliveriesOf(url), [{ target: 'bluesky', status: 'pending' }])
  })
})

describe('fetchTitle', () => {
  test('公開ホストへの転送を3回まで追う', async () => {
    network.respond((url, init) => {
      assert.equal(init.redirect, 'manual')
      const step = Number(new URL(url).pathname.slice(1))
      return step < 3 ? redirect(`/${step + 1}`) : page('<title>到着</title>')
    })
    assert.equal(await fetchTitle('https://example.com/0'), '到着')
    network.respond((url) => redirect(`${url}x`))
    await assert.rejects(fetchTitle('https://example.com/'))
    assert.equal(network.requests.length, 4)
  })

  for (const to of ['http://127.0.0.1/', 'http://[::ffff:10.0.0.1]/', 'http://localhost/', 'http://db.internal/', 'https://example.com:8080/', 'https://u:p@example.com/', 'file:///etc/passwd']) {
    test(`転送先を拒否: ${to}`, async () => {
      network.respond(() => redirect(to))
      await assert.rejects(fetchTitle('https://example.com/'))
      assert.equal(network.requests.length, 1)
    })
  }

  test('HTML 以外とエラー応答は無視する', async () => {
    network.respond(() => page('<title>x</title>', 'application/pdf'))
    assert.equal(await fetchTitle('https://example.com/'), null)
    network.respond(() => new Response('<title>x</title>', { status: 404, headers: { 'Content-Type': 'text/html' } }))
    assert.equal(await fetchTitle('https://example.com/'), null)
  })

  test('512 KB で読み込みを打ち切る', async () => {
    let sent = 0
    const endless = new ReadableStream({
      pull(controller) {
        sent += 65_536
        controller.enqueue(new Uint8Array(65_536).fill(32))
      },
    })
    network.respond(() => new Response(endless, { headers: { 'Content-Type': 'text/html' } }))
    assert.equal(await fetchTitle('https://example.com/'), null)
    assert.ok(sent <= 1024 * 1024)
  })
})

test('extractTitle は壊れた HTML でも短時間で終わる', () => {
  assert.equal(extractTitle('<TITLE lang=ja>\n a \n b </TITLE>'), 'a b')
  assert.equal(extractTitle(`<meta content='it"s > ok' property=og:title><title>x</title>`), 'it"s > ok')
  assert.equal(extractTitle('<title>閉じていない'), null)
  const started = performance.now()
  for (const part of ['<title', '<title>', '<meta ', '<meta a="', '<meta a=\'b" ']) extractTitle(part.repeat(500_000 / part.length))
  assert.ok(performance.now() - started < 1_000)
})
