import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { fetchPage, parsePage } from '../src/page.ts'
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

describe('補完と、利用者の更新や削除との競合', () => {
  const act = (body: Record<string, unknown>) => pub.postJson('/pub/micropub', body)
  const rename = (url: string, name: string) => act({ action: 'update', url, replace: { name: [name] } })

  /** タイトルの取得を止めた状態で投稿し、work を行ってから取得を終わらせる */
  async function duringFetch(path: string, work: (url: string) => Promise<unknown>): Promise<string> {
    const { promise, resolve } = Promise.withResolvers<void>()
    network.respond(async () => {
      await promise
      return page('<title>取得した題</title>')
    })
    const url = await pub.created({ 'bookmark-of': [`https://example.com/${path}`], content: ['元'] })
    await eventually(async () => network.requests.length, (count) => count > 0)
    await work(url)
    resolve()
    return url
  }
  const settled = () => new Promise((resolve) => setTimeout(resolve, 300))

  test('取得中に更新しても、両方の変更が残る', async () => {
    const url = await duringFetch('race-update', (url) => act({ action: 'update', url, replace: { content: ['新'] } }))
    assert.deepEqual((await enriched(url)).name, ['取得した題'])
    assert.deepEqual((await pub.source(url)).content, ['新'])
  })

  test('利用者の name は、補完の前でも後でも優先される', async () => {
    const early = await duringFetch('name-early', (url) => rename(url, '指定した題'))
    await settled()
    assert.deepEqual((await citeOf(early)).name, ['指定した題'])

    network.respond(() => page('<title>取得した題</title>'))
    const late = await pub.created({ 'bookmark-of': ['https://example.com/name-late'] })
    await enriched(late)
    // 関係のない更新を挟んでも、補った題であることを忘れない
    await act({ action: 'update', url: late, add: { category: ['a'] } })
    assert.deepEqual((await citeOf(late)).name, ['取得した題'])
    assert.equal((await rename(late, '指定した題')).status, 204)
    const source = await pub.source(late)
    assert.deepEqual(source['bookmark-of'][0].properties, { url: ['https://example.com/name-late'], name: ['指定した題'] })
    assert.deepEqual(Object.keys(source).sort(), ['bookmark-of', 'category', 'published', 'url'])
  })

  test('h-cite で指定した題は、name で置き換えない', async () => {
    const cite = { type: ['h-cite'], properties: { name: ['本来の題'], url: ['https://example.com/explicit'] } }
    const url = await pub.created({ 'bookmark-of': [cite] })
    await rename(url, '別名')
    assert.deepEqual((await citeOf(url)).name, ['本来の題'])
    assert.deepEqual((await pub.source(url)).name, ['別名'])
  })

  test('取得中に削除された投稿は変更しない', async () => {
    const url = await duringFetch('race-delete', (url) => act({ action: 'delete', url }))
    await settled()
    assert.equal((await pub.request(new URL(url).pathname)).status, 410)
    await act({ action: 'undelete', url })
    assert.equal((await citeOf(url)).name, undefined)
  })
})

const fetchTitle = async (url: string) => (await fetchPage(url))?.title ?? null

describe('fetchPage', () => {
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

const title = (html: string) => parsePage(html).title

test('parsePage は壊れた HTML でも短時間で終わる', () => {
  assert.equal(title('<TITLE lang=ja>\n a \n b </TITLE>'), 'a b')
  assert.equal(title(`<meta content='it"s > ok' property=og:title><title>x</title>`), 'it"s > ok')
  assert.equal(title('<title>閉じていない'), null)
  assert.equal(title('<title>&toString; &valueOf; &amp;</title>'), '&toString; &valueOf; &')
  const started = performance.now()
  for (const part of ['<title', '<title>', '<meta ', '<meta a="', '<meta a=\'b" ']) parsePage(part.repeat(500_000 / part.length))
  assert.ok(performance.now() - started < 1_000)
})

test('説明文と画像の URL を読む', () => {
  const base = new URL('https://example.com/a/b')
  const html = `<meta name="description" content="説明">
    <meta property="og:description" content=" OG &amp;\n 説明 "><meta property="og:image" content="/i.png?a=1&amp;b=2"><meta property="og:image" content="/2.png">`
  assert.deepEqual(parsePage(html, base), { title: null, description: 'OG & 説明', image: 'https://example.com/i.png?a=1&b=2' })
  assert.equal(parsePage('<meta name="description" content="説明">').description, '説明')
  assert.equal(parsePage('<meta property="og:image" content="http://[">', base).image, null)
})
