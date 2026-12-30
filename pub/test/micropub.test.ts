import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createPost, getPost, updatePost } from '../src/db.ts'
import { normalizePost } from '../src/micropub/normalize.ts'
import { newTid } from '../src/tid.ts'
import { TOKEN, assertError, idOf, location, mockNetwork, startPub } from './helper.ts'

mockNetwork()
const pub = startPub({ pauseDelivery: true })
const cite = (url: string) => ({ type: ['h-cite'], properties: { url: [url] } })
const update = (url: string, ops: Record<string, unknown>) => pub.postJson('/pub/micropub', { action: 'update', url, ...ops })
const act = (action: string, url: string) => pub.postJson('/pub/micropub', { action, url })

describe('作成', () => {
  const TYPES: [string, Record<string, string>][] = [
    ['note', { content: 'メモ' }],
    ['bookmark', { 'bookmark-of': 'https://example.com/b', content: 'コメント' }],
    ['read', { 'read-of': '吾輩は猫である', 'read-status': 'finished' }],
    ['watch', { 'watch-of': 'https://example.com/w' }],
    ['listen', { 'listen-of': 'https://example.com/l' }],
    ['photo', { photo: 'https://example.com/p.jpg', content: '写真' }],
  ]
  const headers = { Authorization: `Bearer ${TOKEN}` }
  const ENCODINGS: Record<string, (fields: Record<string, string>) => Promise<Response>> = {
    form: (fields) => pub.request('/pub/micropub', { method: 'POST', headers, body: new URLSearchParams({ h: 'entry', ...fields }) }),
    multipart: (fields) => {
      const body = new FormData()
      for (const [key, value] of Object.entries({ h: 'entry', ...fields })) body.append(key, value)
      return pub.request('/pub/micropub', { method: 'POST', headers, body })
    },
    json: (fields) => pub.create(Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, [value]]))),
  }
  for (const [encoding, send] of Object.entries(ENCODINGS)) {
    for (const [type, fields] of TYPES) {
      test(`${encoding} で ${type} を作成する`, async () => {
        const url = await location(await send(fields))
        assert.match(url, /^https:\/\/chroju\.dev\/pub\/[2-7a-z]{13}$/)
        assert.equal(await pub.typeOf(url), type)
        const source = await pub.source(url)
        for (const [key, value] of Object.entries(fields)) {
          const expected = !key.endsWith('-of')
            ? value
            : value.startsWith('https:') ? cite(value) : { type: ['h-cite'], properties: { name: [value] } }
          assert.deepEqual(source[key], [expected])
        }
        assert.match(source.published![0], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+09:00$/)
        assert.equal((await pub.request(new URL(url).pathname)).status, 200)
      })
    }
  }

  test('ID は作成順に並ぶ', async () => {
    const ids = []
    for (let i = 0; i < 5; i++) ids.push(idOf(await pub.created({ content: [String(i)] })))
    assert.deepEqual(ids, [...ids].sort())
    assert.equal(new Set(ids).size, 5)
  })

  test('name は対象のタイトルになり、h-cite の name があればそちらを優先する', async () => {
    const url = await pub.created({ name: [' ページの\n題 '], 'bookmark-of': ['https://example.com/'] })
    const source = await pub.source(url)
    assert.deepEqual(source['bookmark-of'][0].properties, { url: ['https://example.com/'], name: ['ページの 題'] })
    assert.equal(source.name, undefined)

    const book = { type: ['h-cite'], properties: { name: ['本'], author: ['著者'], url: ['https://example.com/book'], uid: ['x'] } }
    const other = await pub.source(await pub.created({ 'read-of': [book], name: ['別名'] }))
    assert.deepEqual(other['read-of'][0].properties, { name: ['本'], url: ['https://example.com/book'], author: ['著者'] })
  })

  test('name から付いたタイトルは、後から name で何度でも変えられる', async () => {
    const url = await pub.created({ name: ['元の題'], 'bookmark-of': ['https://example.com/'] })
    const update = async (operations: Record<string, unknown>) => {
      assert.equal((await pub.postJson('/pub/micropub', { action: 'update', url, ...operations })).status, 204)
      const { name, 'bookmark-of': cites } = await pub.source(url)
      return [cites?.[0].properties.name?.[0], name?.[0]]
    }
    assert.deepEqual(await update({ replace: { name: ['新しい題'] } }), ['新しい題', undefined])
    assert.deepEqual(await update({ add: { category: ['a'] } }), ['新しい題', undefined])
    assert.deepEqual(await update({ replace: { name: ['さらに新しい題'] } }), ['さらに新しい題', undefined])

    // h-cite の中で指定した題は、投稿の name と独立している
    const cite = { type: ['h-cite'], properties: { name: ['明示した題'], url: ['https://example.com/'] } }
    assert.deepEqual(await update({ replace: { 'bookmark-of': [cite] } }), ['明示した題', undefined])
    assert.deepEqual(await update({ replace: { name: ['別名'] } }), ['明示した題', '別名'])
  })

  test('表示していない対象のタイトルは、name の更新で失わない', async () => {
    const url = await pub.created({ name: ['元の題'], 'bookmark-of': ['https://example.com/'] })
    await pub.postJson('/pub/micropub', { action: 'update', url, add: { 'read-of': ['https://example.org/'] }, replace: { name: ['読んだ題'] } })
    const source = await pub.source(url)
    assert.deepEqual([source['read-of'][0].properties.name, source['bookmark-of'][0].properties.name], [['読んだ題'], ['元の題']])
  })

  test('コロンを含む書名を URL と誤認しない', async () => {
    const source = await pub.source(await pub.created({ 'read-of': ['Re:ゼロから始める異世界生活'] }))
    assert.deepEqual(source['read-of'][0].properties, { name: ['Re:ゼロから始める異世界生活'] })
  })

  test('published はオフセット付きで残し、未知のプロパティと命令は保存しない', async () => {
    const source = await pub.source(
      await pub.created({ content: ['x'], published: ['2026-01-02T03:04:05-05:00'], 'mp-slug': ['a'], unknown: ['b'], category: ['a', 'a', 'b'], 'post-status': ['published'], visibility: ['public'] })
    )
    assert.deepEqual(Object.keys(source).sort(), ['category', 'content', 'published', 'url'])
    assert.deepEqual(source.published, ['2026-01-02T03:04:05-05:00'])
    assert.deepEqual(source.category, ['a', 'b'])
    const local = await pub.source(await pub.created({ content: ['x'], published: ['2026-01-02T03:04'] }))
    assert.deepEqual(local.published, ['2026-01-02T03:04+09:00'])
  })

  test('計測用のパラメータだけを除く', async () => {
    const source = await pub.source(
      await pub.created({ 'bookmark-of': ['https://example.com/?utm_source=x&q=a%20b&fbclid=1&gclid=2&empty#h'] })
    )
    assert.equal(source['bookmark-of'][0].properties.url[0], 'https://example.com/?q=a%20b&empty#h')
  })

  test('HTML らしい文字列はそのまま保存し、ページではエスケープする', async () => {
    const content = `<script>alert(1)</script>"'&\u0000<img src=x onerror=alert(1)>`
    const url = await pub.created({ content: [content], name: ['</title><script>'] })
    assert.deepEqual((await pub.source(url)).content, [content.replace('\u0000', '')])
    for (const path of [new URL(url).pathname, '/pub', '/pub/feed.xml']) {
      const body = await (await pub.request(path)).text()
      // ページ自体のスクリプトと画像は除く
      assert.doesNotMatch(body, /<\/title><script>|<script>alert|<img src=x/)
      assert.match(body, /&lt;script&gt;/)
    }
  })

  const REJECTED: Record<string, Record<string, unknown[]>> = {
    '内容がない': {},
    '空白だけの content': { content: ['  '] },
    'HTML の content': { content: [{ html: '<b>x</b>' }] },
    '複数の content': { content: ['a', 'b'] },
    '下書き': { content: ['x'], 'post-status': ['draft'] },
    '非公開': { content: ['x'], visibility: ['private'] },
    '限定公開': { content: ['x'], visibility: ['unlisted'] },
    '未知の配信先': { content: ['x'], 'mp-syndicate-to': ['mastodon'] },
    '不正な read-status': { 'read-of': ['本'], 'read-status': ['done'] },
    '存在しない日付': { content: ['x'], published: ['2026-02-30T00:00:00Z'] },
    '日付だけの published': { content: ['x'], published: ['2026-02-03'] },
    'name も url もない h-cite': { 'read-of': [{ type: ['h-cite'], properties: { author: ['a'] } }] },
    'h-cite 以外のオブジェクト': { 'read-of': [{ type: ['h-card'], properties: { name: ['a'] } }] },
    '保存されていない Pub の画像': { photo: ['https://chroju.dev/pub/media/3222222222222'] },
  }
  for (const [name, properties] of Object.entries(REJECTED)) {
    test(`拒否: ${name}`, async () => {
      const before = await pub.count('posts')
      await assertError(await pub.create(properties), 400)
      assert.equal(await pub.count('posts'), before)
    })
  }

  for (const url of [
    'javascript:alert(1)',
    'ftp://example.com/',
    'https://user:pass@example.com/',
    'http://localhost/',
    'http://127.0.0.1/',
    'http://2130706433/',
    'http://0x7f.1/',
    'http://[::1]/',
    'http://intranet/',
    'http://printer.local/',
    'http://localhost./',
    'https://example.com/?access_token=x',
    'https://example.com/?a=1&TOKEN=x',
    'https://example.com/?api_key=x',
    'https://example.com/?api-key=x',
    'https://example.com/?password=x',
    'https://example.com/?sig=x',
    'https://example.com/?signature=x',
    'https://example.com/?X-Amz-Signature=x',
    'https://example.com/?X%2DAmz%2DCredential=x',
    'https://example.com/#access_token=x&state=1',
    'https://example.com/#access_token=x?y',
    'https://example.com/#/callback?token=x',
    'https://example.com/?to\u200bken=x',
    '\u200bjavascript:alert(1)',
    'https://example.com/?next=https%3A%2F%2Fexample.org%2F%3Ftoken%3Dx',
    'https://example.com/?next=%2Fcallback%3Ftoken%3Dx',
    'https://example.com/?next=https%3A%2F%2Fu%3Ap%40example.org%2F',
    'https://example.com/?authorization=x',
    'https://example.com/?private_key=x',
    'https://example.com/?passphrase=x',
    'https://example.com/?session=0123456789abcdef',
    'https://example.com/;jsessionid=x',
    'https://example.com/app%3Bjsessionid=x/page?a=1',
    'https://example.com/?a=1;token=x',
    'https://example.com/?key=AIzaSyA0123456789abcdefghijklmnopqrstuv',
    'https://example.com/?page_token=1&token=x',
    'https://example.com/?sessionid=x',
    'https://example.com/?code=4/0AbCdEfGhIjKlMnOp&state=y',
  ]) {
    test(`URL を拒否: ${url}`, async () => {
      await assertError(await pub.create({ 'bookmark-of': [url] }), 400)
      await assertError(await pub.create({ photo: [url] }), 400)
    })
  }

  test('見出しへのリンクは認証情報とみなさない', async () => {
    await pub.created({ 'bookmark-of': ['https://example.com/docs#access-token'] })
  })

  test('公開する文章の中の認証情報も拒否し、項目名だけを知らせる', async () => {
    const url = 'https://example.com/?token=s3cret'
    const mark = { type: ['h-cite'], properties: { name: [url], url: ['https://example.com/'] } }
    for (const properties of [
      { content: [`これを見て ${url} ね`] },
      { content: ['（https://user:s3cret@example.com/）'] },
      { content: ['https://exam\u200bple.com/?to\u200bken=s3cret'] },
      { content: ['x'], name: [url] },
      { 'bookmark-of': ['https://example.com/'], name: ['example.com/?token=s3cret'] },
      { 'bookmark-of': [mark] },
      { 'read-of': ['example.com/path?token=s3cret'] },
      { 'read-of': ['//example.com/?token=s3cret'] },
      { 'read-of': ['user:s3cret@example.com/'] },
      { photo: ['https://example.com/a.jpg'], 'mp-photo-alt': [url] },
    ] as Record<string, unknown[]>[]) {
      const response = await pub.create(properties)
      const body = await response.text()
      assert.equal(response.status, 400, JSON.stringify(properties))
      assert.doesNotMatch(body, /s3cret/)
      assert.match(body, /token|ユーザー名|パスワード/)
    }
  })

  test('認証情報ではない似た表記は受け付ける', async () => {
    for (const properties of [
      { content: ['token=x を渡す。https://example.com/?key=a&code=b 連絡は a@example.com'] },
      { content: ['https://example.com/@user と https://example.com/#access-token'] },
      { 'read-of': ['秘密?'] },
      { 'read-of': ['example.com/path?page=1'] },
      { 'bookmark-of': ['https://example.com/?q=token&key=1&next=https%3A%2F%2Fexample.org%2F%3Fa%3D1'] },
    ] as Record<string, unknown[]>[]) {
      await pub.created(properties)
    }
  })

  test('秘密ではない token、session、code、mailto は受け付ける', async () => {
    for (const query of [
      'page_token=CAUQAA',
      'next_token=x',
      'nextPageToken=x',
      'ptoken=x',
      'session=keynote-12',
      'session=基調講演とパネルディスカッションの記録',
      'code=JP&state=tokyo',
      'to=mailto:me@example.com',
      'key=value',
    ]) {
      await pub.created({ 'bookmark-of': [`https://example.com/?${query}`] })
    }
    await pub.created({ 'read-of': ['mailto:me@example.com'] })
  })

  test('分類の中の認証情報も拒否する', async () => {
    for (const category of ['https://example.com/?token=x', 'example.com/?token=x']) {
      await assertError(await pub.create({ content: ['x'], category: ['a', category] }), 400)
    }
  })

  test('共有された「題 URL」を、URL と題に分ける', async () => {
    const parse = async (value: string, more: Record<string, unknown[]> = {}) =>
      (await pub.source(await pub.created({ 'bookmark-of': [value], ...more })))['bookmark-of'][0].properties
    const url = 'https://example.com/a?b=1'
    for (const [value, name, expected = url] of [
      [`記事の題 ${url}`, '記事の題'],
      [`記事の題\n${url}\n`, '記事の題'],
      [`${url}\n記事の題`, '記事の題'],
      [`記事の題 - ${url}`, '記事の題'],
      [`記事の題（${url}）`, '記事の題'],
      [`Data: A Love Story ${url}`, 'Data: A Love Story'],
      [`前 ${url} 後`, '前 後'],
      ['百科 https://ja.example.org/wiki/日本_(国)', '百科', 'https://ja.example.org/wiki/%E6%97%A5%E6%9C%AC_(%E5%9B%BD)'],
      ['控え https://web.example.org/web/https://example.com/', '控え', 'https://web.example.org/web/https://example.com/'],
    ] as [string, string, string?][]) {
      assert.deepEqual(await parse(value), { url: [expected], name: [name] }, value)
    }
    // 明示された name を優先する
    assert.deepEqual(await parse(`共有の題 ${url}`, { name: ['指定した題'] }), { url: [url], name: ['指定した題'] })
    // URL だけなら題はなく、全体が日本語を含む URL でも分けない
    assert.deepEqual(await parse('https://ja.example.org/wiki/日本'), { url: ['https://ja.example.org/wiki/%E6%97%A5%E6%9C%AC'] })
    // 0個か複数なら、これまでどおり全体を題とみなす
    for (const value of ['題だけ', '比較 https://a.example/ https://b.example/']) assert.deepEqual(await parse(value), { name: [value] })

    for (const value of ['題 https://example.com/?token=x', '題 http://localhost/', 'javascript:alert(1) https://example.com/']) {
      await assertError(await pub.create({ 'bookmark-of': [value] }), 400)
    }
  })

  test('共有から付いた題は、後から name で置き換えられる', async () => {
    const url = await pub.created({ 'bookmark-of': ['共有の題 https://example.com/'] })
    assert.equal((await update(url, { replace: { name: ['新しい題'] } })).status, 204)
    assert.deepEqual((await pub.source(url))['bookmark-of'][0].properties, { url: ['https://example.com/'], name: ['新しい題'] })
  })

  test('スキームに似た語で始まる題を URL と誤認しない', async () => {
    for (const title of ['Data: A Love Story', 'File: 001', 'Blob: x', 'JavaScript: The Good Parts']) {
      assert.deepEqual((await pub.source(await pub.created({ 'read-of': [title] })))['read-of'][0].properties, { name: [title] })
    }
  })

  test('JSON の type を省くと h-entry とみなす', async () => {
    const send = (extra: Record<string, unknown>) => pub.postJson('/pub/micropub', { properties: { content: ['型なし'] }, ...extra })
    assert.deepEqual((await pub.source(await location(await send({})))).content, ['型なし'])
    for (const type of [['h-event'], ['h-entry', 'h-event'], [], 'h-entry', null]) await assertError(await send({ type }), 400)
  })

  test('URL は2048文字まで', async () => {
    const url = (length: number) => 'https://example.com/'.padEnd(length, 'a')
    await pub.created({ 'bookmark-of': [url(2048)] })
    await assertError(await pub.create({ 'bookmark-of': [url(2049)] }), 400)
    // 保存する形では、日本語の1文字が9文字になる
    await assertError(await pub.create({ photo: [`https://example.com/${'あ'.repeat(300)}`] }), 400)
  })

  test('JSON では mp-* を properties の外にも置ける', async () => {
    const send = (extra: Record<string, unknown>) =>
      pub.postJson('/pub/micropub', { type: ['h-entry'], properties: { photo: ['https://example.com/a.jpg'] }, ...extra })
    const url = await location(await send({ 'mp-syndicate-to': 'bluesky', 'mp-photo-alt': ['代替'] }))
    assert.deepEqual((await pub.deliveriesOf(url)).map((delivery) => delivery.target), ['bluesky'])
    assert.deepEqual((await pub.source(url)).photo, [{ value: 'https://example.com/a.jpg', alt: '代替' }])
    await assertError(await send({ 'mp-syndicate-to': ['unknown'] }), 400)
  })

  test('フォームの角括弧付きの項目を解釈する', async () => {
    const send = (fields: Record<string, string>) => pub.authed('/pub/micropub', { method: 'POST', body: new URLSearchParams(fields) })
    assert.deepEqual((await pub.source(await location(await send({ 'content[value]': '本文' })))).content, ['本文'])
    const listed = await pub.source(await location(await send({ content: 'x', 'category[0]': 'a', 'category[1]': 'b' })))
    assert.deepEqual(listed.category, ['a', 'b'])
    for (const fields of [
      { 'content[html]': '<b>x</b>' },
      { 'content[html]': '<b>x</b>', 'content[value]': 'x' },
      { 'bookmark-of': 'https://example.com/', 'content[html]': '<b>x</b>' },
      { 'content[value]': 'x', content: 'y' },
      { content: 'x', 'content[0][html]': 'y' },
    ]) {
      await assertError(await send(fields as unknown as Record<string, string>), 400)
    }
  })

  test('不正なボディは 400', async () => {
    const send = (type: string, body: string) => pub.authed('/pub/micropub', { method: 'POST', body, headers: { 'Content-Type': type } })
    await assertError(await send('application/json', '{'), 400)
    await assertError(await send('application/json', '[]'), 400)
    await assertError(await send('text/plain', 'x'), 400)
    await assertError(await send('multipart/form-data; boundary=x', 'broken'), 400)
    await assertError(await send('application/json', JSON.stringify({ type: ['h-entry'], properties: { content: 'x' } })), 400)
    await assertError(await send('application/json', JSON.stringify({ type: ['h-event'], properties: { content: ['x'] } })), 400)
    await assertError(await send('application/json', JSON.stringify({ action: 'publish' })), 400)
    await assertError(await send('application/x-www-form-urlencoded', `content=${'x'.repeat(1_000_001)}`), 413)
  })
})

describe('配信行', () => {
  test('指定した配信先の行だけを投稿と一緒に保存する', async () => {
    const url = await pub.created({ content: ['x'], 'mp-syndicate-to': ['bluesky', 'pleroma', 'bluesky'] })
    assert.deepEqual(await pub.deliveriesOf(url), [
      { target: 'bluesky', status: 'pending' },
      { target: 'pleroma', status: 'pending' },
    ])
    assert.deepEqual(await pub.deliveriesOf(await pub.created({ content: ['x'] })), [])
  })

  test('配信行を保存できなければ投稿も保存しない', async () => {
    const before = await pub.count('posts')
    await pub.db.prepare(`CREATE TRIGGER fail_delivery BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT, 'test'); END`).run()
    try {
      await assertError(await pub.create({ content: ['x'], 'mp-syndicate-to': ['bluesky'] }), 500, 'server_error')
    } finally {
      await pub.db.prepare('DROP TRIGGER fail_delivery').run()
    }
    assert.equal(await pub.count('posts'), before)
  })
})

describe('Idempotency-Key', () => {
  test('同じキーには最初の投稿の URL を返す', async () => {
    const headers = { 'Idempotency-Key': 'sequential' }
    const url = await pub.created({ content: ['first'] }, headers)
    assert.equal(await pub.created({ content: ['second'] }, headers), url)
    assert.deepEqual((await pub.source(url)).content, ['first'])
    assert.notEqual(await pub.created({ content: ['third'] }), url)
  })

  test('同時に届いても1件だけ保存する', async () => {
    const [posts, deliveries] = [await pub.count('posts'), await pub.count('deliveries')]
    const properties = { content: ['同時'], 'mp-syndicate-to': ['bluesky'] }
    const urls = await Promise.all(Array.from({ length: 5 }, () => pub.created(properties, { 'Idempotency-Key': 'concurrent' })))
    assert.equal(new Set(urls).size, 1)
    assert.equal(await pub.count('posts'), posts + 1)
    assert.equal(await pub.count('deliveries'), deliveries + 1)
  })
})

describe('更新', () => {
  test('replace、add、delete を適用し、URL は変わらない', async () => {
    const url = await pub.created({ content: ['old'], category: ['a', 'b'], name: ['題'] })
    const published = (await pub.source(url)).published
    assert.equal((await update(url, { replace: { content: ['new'] }, add: { category: ['c'] }, delete: ['name'] })).status, 204)
    assert.deepEqual(await pub.source(url), { content: ['new'], category: ['a', 'b', 'c'], published, url: [url] })
    assert.equal((await update(url, { delete: { category: ['b'] } })).status, 204)
    assert.deepEqual((await pub.source(url)).category, ['a', 'c'])
    assert.equal((await pub.request(new URL(url).pathname)).status, 200)
  })

  test('種別を判定し直す', async () => {
    const url = await pub.created({ content: ['x'] })
    await update(url, { add: { 'read-of': ['本'] } })
    assert.equal(await pub.typeOf(url), 'read')
    assert.equal((await update(url, { delete: { 'read-of': ['本'] } })).status, 204)
    assert.equal(await pub.typeOf(url), 'note')
  })

  test('写真の代替テキストを保ったまま追加と削除ができる', async () => {
    const [a, b] = ['https://example.com/a.jpg', 'https://example.com/b.jpg']
    const url = await pub.created({ photo: [a], 'mp-photo-alt': ['A'] })
    await update(url, { add: { photo: [b], 'mp-photo-alt': ['B'] } })
    assert.deepEqual((await pub.source(url)).photo, [{ value: a, alt: 'A' }, { value: b, alt: 'B' }])
    await update(url, { delete: { photo: [a] } })
    assert.deepEqual((await pub.source(url)).photo, [{ value: b, alt: 'B' }])
  })

  test('不正な更新を拒否し、内容を変えない', async () => {
    const url = await pub.created({ content: ['x'], category: ['a'] })
    const before = await pub.source(url)
    for (const ops of [
      {},
      { replace: { category: ['b'] }, add: { category: ['c'] } },
      { replace: { category: ['b'] }, delete: ['category'] },
      { add: { category: ['b'] }, delete: { category: ['a'] } },
      { replace: { content: 'x' } },
      { replace: { content: [{ html: 'x' }] } },
      { add: { content: ['y'] } },
      { delete: ['content'] },
      { replace: { 'post-status': ['draft'] } },
      { replace: { visibility: ['private'] } },
      { add: { 'bookmark-of': ['http://localhost/'] } },
      { 'mp-syndicate-to': ['unknown'] },
    ]) {
      await assertError(await update(url, ops), 400)
    }
    assert.deepEqual(await pub.source(url), before)
    await assertError(await update('https://chroju.dev/pub/3222222222222', { replace: { content: ['x'] } }), 400)
    await assertError(await update('https://example.com/pub/3222222222222', { replace: { content: ['x'] } }), 400)
  })

  test('まだ配信していない配信先だけに配信を追加する', async () => {
    const url = await pub.created({ content: ['x'], 'mp-syndicate-to': ['bluesky'] })
    await pub.db.prepare(`UPDATE deliveries SET status = 'succeeded' WHERE source_id = ?`).bind(idOf(url)).run()
    assert.equal((await update(url, { add: { 'mp-syndicate-to': ['bluesky', 'pleroma'] } })).status, 204)
    assert.deepEqual(await pub.deliveriesOf(url), [
      { target: 'bluesky', status: 'succeeded' },
      { target: 'pleroma', status: 'pending' },
    ])
  })

  test('同時に更新しても、どちらの変更も失われない', async () => {
    const url = await pub.created({ content: ['x'] })
    const responses = await Promise.all([update(url, { add: { category: ['a'] } }), update(url, { add: { category: ['b'] } })])
    assert.deepEqual(responses.map((response) => response.status), [204, 204])
    assert.deepEqual((await pub.source(url)).category?.sort(), ['a', 'b'])
  })
})

describe('保存の競合', () => {
  const now = Date.now()
  const note = (content: string) => normalizePost(new Map([['content', [content]]]), '2026-01-01T00:00:00Z')

  test('ID が衝突したら別の ID で保存し、既存の投稿と配信行に触れない', async () => {
    const first = await createPost(pub.db, note('先'), { targets: [], now })
    const ids = [first.id, first.id, newTid()]
    const second = await createPost(pub.db, note('後'), { targets: ['bluesky'], now, idempotencyKey: 'collision', nextId: () => ids.shift()! })
    assert.equal(second.created, true)
    assert.notEqual(second.id, first.id)
    assert.deepEqual((await getPost(pub.db, first.id))!.properties.content, ['先'])
    assert.deepEqual(await pub.deliveriesOf(first.id), [])
    assert.equal((await pub.deliveriesOf(second.id)).length, 1)
  })

  test('同じミリ秒の更新で負けた側は、配信行を追加しない', async () => {
    const { id } = await createPost(pub.db, note('元'), { targets: [], now })
    const current = (await getPost(pub.db, id))!
    const options = { derivedName: null, now }
    assert.equal((await updatePost(pub.db, current, note('勝ち'), options)).updated, true)
    assert.deepEqual(await updatePost(pub.db, current, note('負け'), { ...options, targets: ['bluesky'] }), { updated: false, deliveryIds: [] })
    assert.deepEqual((await getPost(pub.db, id))!.properties.content, ['勝ち'])
    assert.deepEqual(await pub.deliveriesOf(id), [])
  })
})

describe('削除', () => {
  test('410 になり、一覧から消え、undelete で戻る', async () => {
    const url = await pub.created({ content: ['消える投稿'], category: ['消えるタグ'], 'mp-syndicate-to': ['bluesky', 'pleroma'] })
    const path = new URL(url).pathname
    await pub.db.prepare(`UPDATE deliveries SET status = 'succeeded' WHERE source_id = ? AND target = 'bluesky'`).bind(idOf(url)).run()
    const categories = async () => ((await (await pub.authed('/pub/micropub?q=category')).json()) as { categories: string[] }).categories
    assert.ok((await categories()).includes('消えるタグ'))

    assert.equal((await act('delete', url)).status, 204)
    assert.equal((await act('delete', url)).status, 204)
    assert.equal((await pub.request(path)).status, 410)
    assert.doesNotMatch(await (await pub.request('/pub')).text(), /消える投稿/)
    assert.ok(!(await categories()).includes('消えるタグ'))
    await assertError(await pub.authed(`/pub/micropub?q=source&url=${url}`), 400)
    await assertError(await update(url, { replace: { content: ['y'] } }), 400)
    assert.deepEqual(await pub.deliveriesOf(url), [
      { target: 'bluesky', status: 'succeeded' },
      { target: 'pleroma', status: 'canceled' },
    ])

    assert.equal((await act('undelete', url)).status, 204)
    assert.equal((await pub.request(path)).status, 200)
    assert.deepEqual((await pub.source(url)).content, ['消える投稿'])
    // 取り消した配信は、指定し直したときだけ再開する
    assert.equal((await pub.deliveriesOf(url))[1]!.status, 'canceled')
    await update(url, { 'mp-syndicate-to': ['pleroma'] })
    assert.equal((await pub.deliveriesOf(url))[1]!.status, 'pending')
  })

  test('フォームでも削除できる', async () => {
    const url = await pub.created({ content: ['x'] })
    const body = new URLSearchParams({ action: 'delete', url })
    assert.equal((await pub.authed('/pub/micropub', { method: 'POST', body })).status, 204)
    assert.equal((await pub.request(new URL(url).pathname)).status, 410)
  })
})

describe('問い合わせ', () => {
  const query = async (search: string): Promise<any> => {
    const response = await pub.authed(`/pub/micropub?${search}`)
    assert.equal(response.status, 200)
    return response.json()
  }

  test('config と syndicate-to', async () => {
    const targets = [{ uid: 'bluesky', name: 'Bluesky' }, { uid: 'pleroma', name: 'Pleroma' }]
    const config = await query('q=config')
    assert.equal(config['media-endpoint'], 'https://chroju.dev/pub/media')
    assert.deepEqual(config['syndicate-to'], targets)
    assert.deepEqual(config['post-types'].map((type: { type: string }) => type.type), ['note', 'bookmark', 'read', 'watch', 'listen', 'photo'])
    assert.deepEqual(await query('q=syndicate-to'), { 'syndicate-to': targets })
  })

  test('source は properties[] で絞り込める', async () => {
    const url = await pub.created({ content: ['x'], category: ['a'] })
    assert.deepEqual((await query(`q=source&url=${url}`)).type, ['h-entry'])
    assert.deepEqual(await query(`q=source&url=${url}&properties[]=content&properties[]=category`), {
      properties: { content: ['x'], category: ['a'] },
    })
  })

  test('source の一覧は published の新しい順で、before で続きを取れる', async () => {
    const urls = []
    for (const day of ['03', '01', '02']) urls.push(await pub.created({ content: [day], published: [`2099-01-${day}T00:00:00+09:00`] }))
    const first = await query('q=source&limit=2')
    assert.deepEqual(first.items.map((item: any) => item.properties.url[0]), [urls[0], urls[2]])
    assert.equal(first.paging.before, idOf(urls[2]!))
    const second = await query(`q=source&limit=1&before=${first.paging.before}`)
    assert.deepEqual(second.items[0].properties.url, [urls[1]])
  })

  test('同じ日時の投稿も、重複や漏れなくページ送りできる', async () => {
    const urls: string[] = []
    for (let i = 0; i < 5; i++) urls.push(await pub.created({ content: [`同時刻${i}`], published: ['2098-01-01T00:00:00Z'], category: ['same'] }))
    const seen: string[] = []
    let before = idOf(await pub.created({ content: ['直前'], published: ['2098-01-01T00:00:01Z'] }))
    for (let page = 0; page < 3; page++) {
      const { items, paging } = await query(`q=source&limit=2&before=${before}`)
      seen.push(...items.map((item: any) => item.properties.url[0]))
      before = paging.before
    }
    assert.deepEqual(seen.slice(0, 5), urls.reverse())
  })

  test('不正な問い合わせは 400', async () => {
    for (const search of ['', 'q=unknown', 'q=source&limit=0', 'q=source&limit=x', 'q=source&before=x', 'q=source&url=https://example.com/']) {
      await assertError(await pub.authed(`/pub/micropub?${search}`), 400)
    }
  })
})
