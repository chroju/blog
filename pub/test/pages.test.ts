import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { beforeEach, test } from 'node:test'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import { layout } from '../../src/templates/html.ts'
import { type PostProperties, type PostType, POST_TYPES } from '../src/types.ts'
import { newTid } from '../src/tid.ts'
import { truncate } from '../src/pages/text.ts'
import { idOf, mockNetwork, startPub } from './helper.ts'

mockNetwork()
const pub = startPub({ pauseDelivery: true })

beforeEach(async () => {
  await pub.db.batch(['deliveries', 'posts', 'announcements', 'media'].map((table) => pub.db.prepare(`DELETE FROM ${table}`)))
})

const get = async (path: string, headers: Record<string, string> = {}) => {
  const response = await pub.request(path, { headers })
  return { status: response.status, headers: response.headers, body: await response.text() }
}
const page = async (url: string) => (await get(new URL(url).pathname)).body
const main = (body: string) => /<main[^>]*>([\s\S]*)<\/main>/.exec(body)![1]!
const count = (body: string, pattern: RegExp) => [...body.matchAll(pattern)].length
const entries = (body: string) => body.split('<li class="pub-entry').slice(1)

/** API の検証を通さずに保存する。出力側だけで安全なことを確かめるため */
async function insert(type: PostType, properties: Partial<PostProperties>, publishedAt = Date.now()): Promise<string> {
  const id = newTid()
  await pub.db
    .prepare('INSERT INTO posts (id, type, properties, published, published_at, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, 0, 0, ?)')
    .bind(id, type, JSON.stringify(properties), 'x', publishedAt, id)
    .run()
  return id
}

async function insertMedia(width: number, height: number): Promise<string> {
  const id = newTid()
  await pub.db.prepare("INSERT INTO media VALUES (?, 'image/webp', 1, ?, ?, 0)").bind(id, width, height).run()
  return id
}

async function insertAnnouncement(title: string, createdAt: number, url = `https://chroju.dev/blog/${title}`): Promise<string> {
  const id = newTid()
  await pub.db.prepare('INSERT INTO announcements (id, url, title, created_at) VALUES (?, ?, ?, ?)').bind(id, url, title, createdAt).run()
  return id
}

async function insertDelivery(sourceId: string, target: string, status: string, remoteUrl: string | null, sourceType = 'post'): Promise<void> {
  await pub.db
    .prepare("INSERT INTO deliveries (id, source_type, source_id, target, status, remote_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0)")
    .bind(newTid(), sourceType, sourceId, target, status, remoteUrl)
    .run()
}

test('投稿がなければ、その旨を表示する', async () => {
  const { status, body } = await get('/pub')
  assert.equal(status, 200)
  assert.match(body, /まだ投稿がありません/)
  assert.doesNotMatch(body, /過去の投稿/)
})

test('6種類の投稿を、題、画像、本文、動詞と出典、時刻の順に表示する', async () => {
  const at = (time: string) => [`2026-12-30T${time}:00+09:00`]
  await pub.created({ content: ['メモの本文'], published: at('01:00') })
  await pub.created({ 'bookmark-of': [{ type: ['h-cite'], properties: { name: ['記事の題'], url: ['https://www.example.com/a'] } }], content: ['感想'], photo: ['https://img.example.com/x.png'], published: at('02:00') })
  await pub.created({ 'read-of': [{ type: ['h-cite'], properties: { name: ['書名'], author: ['著者名'] } }], 'read-status': ['reading'], published: at('03:00') })
  await pub.created({ 'watch-of': ['映画'], published: at('04:00') })
  await pub.created({ 'listen-of': ['音楽'], published: at('05:00') })
  await pub.created({ photo: [{ value: 'https://img.example.com/y.png', alt: '説明' }], published: at('06:00') })
  const list = entries((await get('/pub')).body)
  assert.equal(list.length, 6)
  const [photo, listen, watch, read, bookmark, note] = list as [string, string, string, string, string, string]

  assert.match(bookmark, /記事の題[\s\S]*<img[\s\S]*<p>感想<\/p>[\s\S]*<span><img class="pub-favicon" src="https:\/\/www\.google\.com\/s2\/favicons\?sz=32&amp;domain=www\.example\.com" alt=""[^>]* referrerpolicy="no-referrer">example\.com<\/span>[\s\S]*>02:00</)
  assert.match(bookmark, /u-bookmark-of h-cite"><a class="p-name u-url" href="https:\/\/www\.example\.com\/a" rel="noopener">記事の題</)
  assert.match(read, /u-read-of h-cite"><span class="p-name">書名<\/span><data class="p-author" value="著者名">/)
  assert.match(read, /<span>読書中 · 著者名<\/span>/)
  assert.match(watch, /u-watch-of h-cite[\s\S]*<span>見た<\/span>/)
  assert.match(listen, /u-listen-of h-cite[\s\S]*<span>聴いた<\/span>/)
  assert.match(photo, /class="u-photo" src="https:\/\/img\.example\.com\/y\.png" alt="説明" loading="lazy" referrerpolicy="no-referrer"/)
  assert.match(note, /class="pub-text p-name e-content"><p>メモの本文<\/p>/)
  assert.match(note, /<a class="u-url" href="\/pub\/\w{13}"><time class="dt-published" datetime="2026-12-30T01:00:00\+09:00">01:00<\/time><\/a>/)
})

test('一覧は h-feed で、著者の h-card と見出しを持つ', async () => {
  await pub.created({ content: ['x'] })
  const { body } = await get('/pub')
  assert.match(body, /<div class="h-feed">\s*<h1 class="visually-hidden p-name">/)
  assert.match(body, /class="p-author h-card" hidden><data class="p-name" value="chroju"><\/data><data class="u-url" value="https:\/\/chroju\.dev\/">/)
  assert.ok(body.indexOf('<h1') < body.indexOf('<h2'))
})

test('日本時間の日付でまとめ、新しい順に並べる', async () => {
  // UTC では同じ日の2件が日本時間では日をまたぎ、UTC で日をまたぐ2件が同じ日になる
  await pub.created({ content: ['A'], published: ['2026-12-28T14:59:59Z'] })
  await pub.created({ content: ['B'], published: ['2026-12-28T15:00:00Z'] })
  await pub.created({ content: ['C'], published: ['2026-12-29T09:00:00-05:00'] })
  const body = main((await get('/pub')).body)
  assert.deepEqual([...body.matchAll(/<h2>(.*?)<\/h2>|<p>([ABC])<\/p>|<time[^>]*>(.*?)<\/time>/g)].map((m) => m[1] ?? m[2] ?? m[3]), [
    '2026-12-29', 'C', '23:00', 'B', '00:00', '2026-12-28', 'A', '23:59',
  ])
})

test('種別のアイコンに名前を付け、対象のある投稿の本文だけをコメントとして示す', async () => {
  const labels = { note: 'メモ', bookmark: 'ブックマーク', read: '読む', watch: '見る', listen: '聴く', photo: '写真' }
  for (const type of POST_TYPES) {
    const cited = type !== 'note' && type !== 'photo'
    await insert(type, { content: [`本文-${type}`], ...(cited && { [`${type}-of`]: [{ type: ['h-cite'], properties: { name: ['題'] } }] }) })
  }
  const list = entries((await get('/pub')).body)
  assert.equal(list.length, POST_TYPES.length)
  for (const entry of list) {
    const type = /本文-(\w+)/.exec(entry)![1] as PostType
    assert.match(entry, new RegExp(`^[^>]*><svg class="pub-mark" [^>]*role="img" aria-label="${labels[type]}">`))
    const comment = /<div class="pub-text pub-comment e-content" role="group" aria-label="コメント"><p>本文-/
    assert.equal(comment.test(entry), type !== 'note' && type !== 'photo', type)
  }
})

test('自分のブログの記事のブックマークには、専用のアイコンを付ける', async () => {
  const icon = async (url: string, type = 'bookmark') => {
    const location = await pub.created({ [`${type}-of`]: [{ type: ['h-cite'], properties: { name: ['題'], url: [url] } }] })
    return /class="pub-mark"[^>]*aria-label="([^"]+)"/.exec(await page(location))?.[1]
  }
  assert.equal(await icon('https://chroju.dev/blog/entry'), 'ブログ記事')
  assert.equal(await icon('https://chroju.hatenablog.jp/entry/1'), 'ブログ記事')
  assert.equal(await icon('https://chroju.dev/pub/3222222222222'), 'ブックマーク')
  assert.equal(await icon('https://chroju.dev/bio'), 'ブックマーク')
  assert.equal(await icon('https://chroju.dev.example.com/blog/entry'), 'ブックマーク')
  assert.equal(await icon('https://chroju.dev/blog/entry2', 'read'), '読む')
})

test('ファビコンは、対象に URL がある投稿だけに、出典の直前へ付ける', async () => {
  const cite = (properties: object) => [{ type: ['h-cite'], properties }]
  const withUrl = await pub.created({ 'read-of': cite({ name: ['書名'], author: ['著者名'], url: ['https://books.example.com:8443/1'] }), 'read-status': ['finished'] })
  const withoutUrl = await pub.created({ 'read-of': cite({ name: ['書名'], author: ['著者名'] }), 'read-status': ['finished'] })
  const single = await page(withUrl)
  assert.match(single, /<span>読んだ · <img class="pub-favicon" src="[^"]*;domain=books\.example\.com"[^>]*>著者名<\/span>/)
  // ブログの article p img の余白と枠線を打ち消す
  assert.match(single, /\.pub-favicon\{[^}]*margin:0 \.35rem 0 0;border:0/)
  assert.doesNotMatch(main(await page(withoutUrl)), /pub-favicon/)
})

test('種別で絞り込み、その種別の RSS を示す', async () => {
  for (const type of POST_TYPES) await insert(type, { content: [`本文-${type}`] })
  for (const type of POST_TYPES) {
    const { body } = await get(`/pub?type=${type}`)
    assert.deepEqual([...body.matchAll(/本文-(\w+)/g)].map((m) => m[1]), [type])
    assert.match(body, new RegExp(`class="pub-rss"><a href="/pub/feed.xml\\?type=${type}"`))
  }
  const { body } = await get('/pub')
  assert.match(body, /class="pub-rss"><a href="\/pub\/feed\.xml">RSS</)
  assert.doesNotMatch(main(body), /\?type=/)
  for (const query of ['type=unknown', 'type=', 'type=toString', 'before=x', 'before=', 'before=3222222222222', 'type=note&before=3222222222222']) {
    assert.equal((await get(`/pub?${query}`)).status, 404, query)
  }
})

test('50件ずつ表示し、種別を保って過去の投稿と最新へ移動できる', async () => {
  const now = Date.now()
  for (let i = 0; i < 101; i++) await insert(i % 2 ? 'photo' : 'note', { content: [`#${i}#`] }, now - i)
  const numbers = (body: string) => [...body.matchAll(/#(\d+)#/g)].map((m) => Number(m[1]))
  const older = (body: string) => /href="([^"]+)" rel="next">過去の投稿 →/.exec(body)?.[1]?.replaceAll('&amp;', '&')

  const seen: number[] = []
  const sizes: number[] = []
  let path: string | undefined = '/pub'
  while (path) {
    const { body } = await get(path)
    seen.push(...numbers(body))
    sizes.push(numbers(body).length)
    assert.equal(/href="\/pub">← 最新の投稿/.test(body), path !== '/pub')
    path = older(body)
  }
  assert.deepEqual(sizes, [50, 50, 1])
  assert.deepEqual(seen, Array.from({ length: 101 }, (_, i) => i))

  // ちょうど50件なら続きはない
  assert.equal(older((await get('/pub?type=photo')).body), undefined)
  const notes = older((await get('/pub?type=note')).body)!
  assert.match(notes, /^\/pub\?type=note&before=\w{13}$/)
  const last = (await get(notes)).body
  assert.deepEqual(numbers(last), [100])
  assert.match(last, /href="\/pub\?type=note">← 最新の投稿/)
  const end = await get(`/pub?before=${/href="\/pub\/(\w{13})"/.exec(entries(last)[0]!)![1]}`)
  assert.equal(end.status, 200)
  assert.match(end.body, /これより前の投稿はありません/)
})

test('ブログの更新通知を投稿と時刻順に並べ、題から記事へリンクする', async () => {
  const at = (time: string) => Date.parse(`2026-12-30T${time}:00+09:00`)
  await insert('note', { content: ['朝のメモ'] }, at('08:00'))
  const id = await insertAnnouncement('<記事> & 題', at('09:30'), 'https://chroju.hatenablog.jp/entry/1?a=1&b=2')
  await insertDelivery(id, 'bluesky', 'succeeded', 'https://bsky.app/profile/x/post/1', 'announcement')
  await insertDelivery(id, 'pleroma', 'failed', 'https://pleroma.example/notice/1', 'announcement')
  await insert('note', { content: ['昼のメモ'] }, at('12:00'))

  const list = entries((await get('/pub')).body)
  assert.equal(list.length, 3)
  assert.match(list[0]!, /昼のメモ/)
  assert.match(list[2]!, /朝のメモ/)
  const entry = list[1]!
  assert.match(entry, /class="pub-mark"[^>]*aria-label="ブログ記事"/)
  assert.match(entry, /<a class="p-name u-url" href="https:\/\/chroju\.hatenablog\.jp\/entry\/1\?a=1&amp;b=2" rel="noopener">&lt;記事&gt; &amp; 題<\/a>/)
  assert.match(entry, /<time class="dt-published" datetime="2026-12-30T09:30:00[^"]*">09:30<\/time>/)
  assert.equal(count(entry, /u-syndication/g), 1)
  assert.match(entry, /bsky\.app/)
  // 個別ページはないので、リンクもしない
  assert.doesNotMatch(entry, new RegExp(id))
  assert.equal((await get(`/pub/${id}`)).status, 404)

  // 種別で絞った一覧と RSS には載せない
  for (const path of ['/pub?type=bookmark', '/pub?type=note', '/pub/feed.xml']) assert.doesNotMatch((await get(path)).body, /hatenablog/, path)
})

test('更新通知が混ざっても、続きのページで抜けや重複がない', async () => {
  // 同じ時刻のものも含める
  const at = (i: number) => 1_800_000_000_000 - Math.floor(i / 3) * 1000
  for (let i = 0; i < 101; i++) await (i % 7 === 0 ? insertAnnouncement(`n${i}`, at(i)) : insert('note', { content: [`n${i}`] }, at(i)))
  const seen: string[] = []
  for (let path: string | undefined = '/pub'; path; ) {
    const { status, body }: { status: number; body: string } = await get(path)
    assert.equal(status, 200)
    seen.push(...entries(body).map((entry) => />(n\d+)</.exec(entry)![1]!))
    path = /href="([^"]+)" rel="next"/.exec(body)?.[1]
  }
  assert.equal(seen.length, 101)
  assert.equal(new Set(seen).size, 101)

  const only = await insertAnnouncement('最古', 1)
  const end = await get(`/pub?before=${only}`)
  assert.equal(end.status, 200)
  assert.match(end.body, /これより前の投稿はありません/)
  const first = await pub.db.prepare('SELECT id FROM announcements ORDER BY created_at DESC, id DESC LIMIT 1').first<string>('id')
  const after = entries((await get(`/pub?before=${first}`)).body)
  assert.equal(after.length, 50)
})

test('配信が成功した SNS だけを、名前のあるアイコンでリンクする', async () => {
  const url = await pub.created({ content: ['x'] })
  const id = idOf(url)
  await insertDelivery(id, 'bluesky', 'succeeded', 'https://bsky.app/profile/x/post/1')
  await insertDelivery(id, 'pleroma', 'failed', 'https://pleroma.example/notice/1')
  const other = idOf(await pub.created({ content: ['y'] }))
  await insertDelivery(other, 'pleroma', 'succeeded', 'https://pleroma.example/notice/2')
  await insertDelivery(other, 'bluesky', 'pending', null)
  const third = idOf(await pub.created({ content: ['z'] }))
  await insertDelivery(third, 'bluesky', 'succeeded', 'javascript:alert(1)')

  for (const body of [entries((await get('/pub')).body)[2]!, await page(url)]) {
    assert.match(body, /class="pub-icon u-syndication" href="https:\/\/bsky\.app\/profile\/x\/post\/1" rel="noopener" aria-label="Bluesky の投稿"/)
    assert.equal(count(body, /u-syndication/g), 1)
    assert.ok(body.indexOf('u-syndication') < body.indexOf('<time'), 'アイコンは時刻の左')
  }
  const list = (await get('/pub')).body
  assert.match(entries(list)[1]!, /href="https:\/\/pleroma\.example\/notice\/2"[^>]*aria-label="Pleroma の投稿"/)
  assert.equal(count(list, /u-syndication/g), 2)
  assert.doesNotMatch(list, /javascript:/)
})

test('保存した画像には表示時の大きさを付け、外部の画像と混ぜて並べられる', async () => {
  const tall = await insertMedia(1000, 2000)
  const small = await insertMedia(100, 50)
  const url = await pub.created({
    content: ['写真'],
    photo: [{ value: `https://chroju.dev/pub/media/${tall}`, alt: '縦長' }, `https://chroju.dev/pub/media/${small}`, 'https://img.example.com/a.png?x=1&y=2'],
  })
  const images = (body: string) => [...main(body).matchAll(/<img[^>]*>/g)].map((m) => m[0])
  assert.deepEqual(images((await get('/pub')).body), [
    `<img class="u-photo" src="/pub/media/${tall}" alt="縦長" width="135" height="270" loading="lazy">`,
    `<img class="u-photo" src="/pub/media/${small}" alt="" width="100" height="50" loading="lazy">`,
    '<img class="u-photo" src="https://img.example.com/a.png?x=1&amp;y=2" alt="" loading="lazy" referrerpolicy="no-referrer">',
  ])
  const single = await page(url)
  assert.match(images(single)[0]!, /width="288" height="576"/)
  assert.ok(single.includes(`<meta property="og:image" content="https://chroju.dev/pub/media/${tall}">`))
})

test('本文の段落と改行を保ち、URL をリンクにする', async () => {
  const url = await pub.created({ content: ['1行目\n2行目\n\n参考（https://example.com/a?b=1&c=2）。'] })
  assert.ok((await page(url)).includes(
    '<p>1行目<br>2行目</p><p>参考（<a href="https://example.com/a?b=1&amp;c=2" rel="noopener">https://example.com/a?b=1&amp;c=2</a>）。</p>'
  ))
})

test('個別ページに、日時、対象の URL、カテゴリー、一覧への戻り先を表示する', async () => {
  const url = await pub.created({
    'read-of': [{ type: ['h-cite'], properties: { name: ['書名'], url: ['https://example.com/book'], author: ['著者'] } }],
    content: ['感想'],
    category: ['本', 'tech'],
    published: ['2026-12-29T15:30:00Z'],
  })
  const { status, body } = await get(new URL(url).pathname)
  assert.equal(status, 200)
  assert.match(body, /<article class="[^"]*h-entry">/)
  assert.match(body, /<h1 class="pub-title u-read-of h-cite">/)
  assert.match(body, /datetime="2026-12-30T00:30:00\+09:00">2026-12-30 00:30</)
  assert.match(body, /class="pub-target"><a href="https:\/\/example\.com\/book" rel="noopener">https:\/\/example\.com\/book</)
  assert.match(body, /<span class="p-category">本<\/span>, <span class="p-category">tech<\/span>/)
  assert.match(body, /<a href="\/pub">← 投稿の一覧/)
  assert.match(body, /p-author h-card/)
  for (const tag of [
    '<title>書名 - chroju.dev/pub</title>',
    `<link rel="canonical" href="${url}">`,
    '<meta property="og:title" content="書名 - chroju.dev/pub">',
    '<meta property="og:description" content="感想">',
    '<meta property="og:type" content="article">',
    '<meta property="og:image" content="https://chroju.dev/og/site.png">',
  ]) assert.ok(body.includes(tag), tag)
})

test('題は、題、本文の先頭、種別と日付の順に決める', async () => {
  const title = async (properties: Record<string, unknown[]>) => /<title>(.*?) - chroju/.exec(await page(await pub.created(properties)))![1]
  assert.equal(await title({ name: ['メモの題'], content: ['本文'] }), 'メモの題')
  assert.equal(await title({ content: [`${'あ'.repeat(39)}👨‍👩‍👧い`] }), `${'あ'.repeat(39)}👨‍👩‍👧…`)
  assert.equal(await title({ content: ['1行目\n2行目'] }), '1行目 2行目')
  assert.equal(await title({ photo: ['https://img.example.com/a.png'], published: ['2026-12-29T15:00:00Z'] }), '写真 2026-12-30')
  assert.equal(await title({ 'bookmark-of': ['https://example.com/no-title'], content: ['感想'] }), 'example.com/no-title')
  // どの個別ページにも h1 は1つだけある
  for (const properties of [{ content: ['x'] }, { name: ['n'], content: ['x'] }, { 'watch-of': ['w'], name: ['n'] }] as Record<string, string[]>[]) {
    assert.equal(count(await page(await pub.created(properties)), /<h1/g), 1)
  }
})

test('削除した投稿は 410 になり、一覧と RSS から消える', async () => {
  const url = await pub.created({ content: ['消す投稿'] })
  assert.equal((await pub.postJson('/pub/micropub', { action: 'delete', url })).status, 204)
  const gone = await get(new URL(url).pathname)
  assert.equal(gone.status, 410)
  assert.doesNotMatch(gone.body, /消す投稿/)
  for (const path of ['/pub', '/pub/feed.xml']) assert.doesNotMatch((await get(path)).body, /消す投稿/)
  // 削除済みの投稿の位置からも、過去へたどれる
  assert.equal((await get(`/pub?before=${idOf(url)}`)).status, 200)

  const missing = await get('/pub/3222222222222')
  assert.equal(missing.status, 404)
  assert.match(missing.body, /お探しのページは見つかりませんでした/)
  for (const response of [gone, missing]) assert.equal(response.headers.get('Cache-Control'), 'public, max-age=60')
})

test('どの項目に HTML や不正な URL があっても、文字として表示する', async () => {
  const xss = `"'><script>alert(1)</script><img src=x onerror=alert(1)>&]]>`
  const bad = 'javascript:alert(1)//https://example.com'
  const cite = { type: ['h-cite'] as ['h-cite'], properties: { name: [xss] as [string], url: [bad] as [string], author: [xss] as [string] } }
  const common = { content: [`${xss}\n\nhttps://example.com/"onmouseover="alert(1)`] as [string], name: [xss] as [string], category: [xss], photo: [{ value: `https://img.example.com/${xss}`, alt: xss }, bad] }
  const ids = [
    await insert('note', common),
    await insert('photo', common),
    await insert('read', { ...common, 'read-of': [cite] }),
    await insert('watch', { ...common, 'watch-of': [cite] }),
    await insert('listen', { ...common, 'listen-of': [cite] }),
    await insert('bookmark', { ...common, 'bookmark-of': [{ type: ['h-cite'], properties: { url: [`https://example.com/${xss}`] } }] }),
  ]
  await insertDelivery(ids[0]!, xss, 'succeeded', `https://example.com/${xss}`)
  for (const path of ['/pub', ...ids.map((id) => `/pub/${id}`)]) {
    const { status, body } = await get(path)
    assert.equal(status, 200)
    assert.equal(count(body, /<script/g), 4, 'layout() のスクリプトだけ')
    assert.doesNotMatch(body, /(?:href|src)="javascript/)
    // 属性値を除いたタグに、入力から来た要素や属性が残っていない
    assert.doesNotMatch(body.replace(/"[^"]*"/g, '""'), /<img src=x|<[^>]*\son\w+=/)
  }
  const { body } = await get('/pub/feed.xml')
  assert.equal(XMLValidator.validate(body), true)
  for (const item of new XMLParser({ ignoreAttributes: false }).parse(body).rss.channel.item) {
    assert.ok(item.title.includes('<script>alert(1)</script>'), 'フィードの題は文字として残る')
    assert.doesNotMatch(item.description, /<script|<img src=x|href="javascript/)
  }
})

test('RSS は、項目がそろった整形式の XML を返す', async () => {
  const url = await pub.created({
    'bookmark-of': [{ type: ['h-cite'], properties: { name: ['題 & 名'], url: ['https://example.com/a?x=1&y=2'] } }],
    content: ['感想'],
    photo: [{ value: 'https://img.example.com/a.png', alt: '図' }],
    category: ['tech'],
    published: ['2026-12-30T12:41:00+09:00'],
  })
  await insert('note', { content: ['絵文字👨‍👩‍👧 ]]> \u0000\u0008\u000b\ufffe 片割れ\ud83d'] }, 0)
  const { headers, body } = await get('/pub/feed.xml')
  assert.equal(headers.get('Content-Type'), 'application/rss+xml; charset=utf-8')
  assert.equal(headers.get('X-Content-Type-Options'), 'nosniff')
  assert.equal(XMLValidator.validate(body), true)
  assert.doesNotMatch(body, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/)
  assert.ok(body.isWellFormed())

  const { channel } = new XMLParser({ ignoreAttributes: false }).parse(body).rss
  assert.equal(channel.title, 'chroju.dev/pub')
  assert.equal(channel.link, 'https://chroju.dev/pub')
  assert.equal(channel['atom:link']['@_href'], 'https://chroju.dev/pub/feed.xml')
  assert.equal(channel['atom:link']['@_rel'], 'self')
  const [bookmark, note] = channel.item
  assert.equal(bookmark.title, '題 & 名')
  assert.equal(bookmark.link, url)
  assert.deepEqual(bookmark.guid, { '#text': url, '@_isPermaLink': 'true' })
  assert.equal(bookmark.pubDate, 'Wed, 30 Dec 2026 03:41:00 GMT')
  assert.equal(bookmark.category, 'tech')
  assert.equal(
    bookmark.description,
    '<p>感想</p><p><a href="https://example.com/a?x=1&amp;y=2">題 &amp; 名</a>（example.com）</p><p><img src="https://img.example.com/a.png" alt="図"></p>'
  )
  assert.match(note.title, /^絵文字👨‍👩‍👧 \]\]>/)
})

test('RSS は種別で絞り込み、新しい50件までを載せる', async () => {
  const now = Date.now()
  for (let i = 0; i < 52; i++) await insert('note', { content: [`note-${i}`] }, now - i)
  await insert('watch', { 'watch-of': [{ type: ['h-cite'], properties: { name: ['映画'] } }] }, now - 99)
  const titles = (body: string) => [new XMLParser().parse(body).rss.channel.item].flat().map((item) => item.title)
  const all = titles((await get('/pub/feed.xml')).body)
  assert.equal(all.length, 50)
  assert.equal(all[0], 'note-0')
  const watch = (await get('/pub/feed.xml?type=watch')).body
  assert.deepEqual(titles(watch), ['映画'])
  assert.match(watch, /atom:link href="https:\/\/chroju\.dev\/pub\/feed\.xml\?type=watch"/)
  assert.equal((await get('/pub/feed.xml?type=unknown')).status, 404)
  // 投稿がなくても整形式
  assert.equal(XMLValidator.validate((await get('/pub/feed.xml?type=read')).body), true)
})

test('Micropub Endpoint と RSS を見つけられる', async () => {
  const { headers, body } = await get('/pub?type=read')
  assert.equal(headers.get('Link'), '<https://chroju.dev/pub/micropub>; rel="micropub"')
  assert.ok(body.includes('<link rel="micropub" href="https://chroju.dev/pub/micropub">'))
  assert.ok(body.includes('<link rel="alternate" type="application/rss+xml" href="https://chroju.dev/pub/feed.xml" title="chroju.dev/pub">'))
  assert.ok(body.includes('href="https://chroju.dev/pub/feed.xml?type=read" title="読む - chroju.dev/pub"'))
  assert.ok(body.includes('<link rel="canonical" href="https://chroju.dev/pub?type=read">'))
})

test('内容が同じなら 304、変われば新しい内容を返す', async () => {
  const url = await pub.created({ content: ['変更前'] })
  for (const path of ['/pub', '/pub/feed.xml', new URL(url).pathname]) {
    const first = await get(path)
    const etag = first.headers.get('ETag')!
    assert.match(etag, /^W\/"[^"]+"$/)
    assert.equal(first.headers.get('Cache-Control'), 'public, max-age=60')
    for (const known of [etag, etag.slice(2), `"other", ${etag}`]) {
      const again = await get(path, { 'If-None-Match': known })
      assert.deepEqual([again.status, again.body, again.headers.get('ETag')], [304, '', etag])
    }
    assert.equal((await get(path, { 'If-None-Match': '"other"' })).status, 200)
  }
  const { headers } = await get('/pub')
  await pub.postJson('/pub/micropub', { action: 'update', url, replace: { content: ['変更後'] } })
  const changed = await get('/pub', { 'If-None-Match': headers.get('ETag')! })
  assert.equal(changed.status, 200)
  assert.match(changed.body, /変更後/)
})

test('CSP のハッシュは、実際のインラインスクリプトとスタイルに一致する', async () => {
  for (const path of ['/pub', '/pub/3222222222222']) {
    const { headers, body } = await get(path)
    const directives = new Map(headers.get('Content-Security-Policy')!.split('; ').map((directive) => {
      const [name, ...values] = directive.split(' ')
      return [name!, values]
    }))
    const hashes = (tag: string) => [...body.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map((m) => `'sha256-${createHash('sha256').update(m[1]!).digest('base64')}'`)
    const allowed = (name: string) => directives.get(name)!.filter((value) => value.startsWith("'sha256-"))
    assert.equal(hashes('script').length, 2)
    assert.deepEqual(allowed('script-src'), hashes('script'))
    assert.deepEqual(allowed('style-src'), hashes('style'))
    assert.ok(!headers.get('Content-Security-Policy')!.includes('unsafe-inline'))
    // 属性に書いたスクリプトとスタイルはハッシュで許可できない
    assert.doesNotMatch(body, /<[^>]+\s(?:style|on\w+)=/)
    for (const [name, value] of [['script-src', 'https://*.googletagmanager.com'], ['connect-src', 'https://*.google-analytics.com'], ['img-src', 'https:'], ['default-src', "'none'"]]) {
      assert.ok(directives.get(name!)!.includes(value!), name)
    }
    assert.equal(headers.get('X-Content-Type-Options'), 'nosniff')
    assert.equal(headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin')
  }
  // 外部ファイルとして読むのは、許可した提供元だけ
  const sources = [...layout({ title: '', url: '', ogImage: '' }, '').matchAll(/<script[^>]* src="([^"]+)"/g)].map((m) => m[1]!)
  assert.ok(sources.every((src) => src.startsWith('/') || new URL(src).hostname.endsWith('.googletagmanager.com')), sources.join())
})

test('長い本文は、一覧と RSS では途中で切って続きへリンクし、個別ページでは全文を表示する', async () => {
  const content = `${'あ'.repeat(1_500)}中${'い'.repeat(1_500)}終`
  const url = await pub.created({ content: [content] })
  const short = await pub.created({ content: ['う'.repeat(1_000)] })
  const path = new URL(url).pathname

  const [plain, long] = entries((await get('/pub')).body) as [string, string]
  assert.match(plain, new RegExp(`<p>う{1000}</p>`))
  assert.doesNotMatch(plain, /続きを読む/)
  assert.match(long, new RegExp(`<p>あ{1000}…</p></div>\\s*<p class="pub-meta"><a href="${path}">続きを読む</a></p>`))

  const items = new XMLParser().parse((await get('/pub/feed.xml')).body).rss.channel.item
  assert.doesNotMatch(items[0].description, /続きを読む/)
  const decoded = items[1].description.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"')
  assert.match(decoded, new RegExp(`<p>あ{1500}中い{499}…</p><p><a href="${url}">続きを読む</a></p>`))

  const single = await page(url)
  assert.ok(single.includes(`<p>${content}</p>`))
  assert.doesNotMatch(single, /続きを読む/)
  assert.ok((await page(short)).includes('う'.repeat(1_000)))
  // 表示を切っても、API は全文を返す
  assert.deepEqual((await pub.source(url)).content, [content])
})

test('50件すべてが上限の長さでも、一覧と RSS の大きさは抑えられる', async () => {
  for (let i = 0; i < 50; i++) await insert('note', { content: ['長'.repeat(50_000)] })
  assert.equal(count((await get('/pub')).body, /長/g), 50 * 1_000)
  // RSS では題にも40文字を使う
  assert.equal(count((await get('/pub/feed.xml')).body, /長/g), 50 * (2_000 + 40))
})

test('切る位置は、文字と URL の途中を避ける', () => {
  const at = (text: string, max: number) => truncate(text, max).text
  assert.deepEqual(truncate('  12345 ', 5), { text: '12345', truncated: false })
  assert.deepEqual(truncate('123456', 5), { text: '12345…', truncated: true })
  assert.equal(at('123😀5', 4), '123…')
  assert.equal(at(`1${'👨‍👩‍👧'}2`, 5), '1…')
  const url = 'https://example.com/path'
  for (let max = 3; max < 3 + url.length; max++) assert.equal(at(`見て ${url} 続き`, max), '見て…', String(max))
  assert.equal(at(`見て ${url} 続き`, 3 + url.length), `見て ${url}…`)
  assert.equal(at(`${url}/${'a'.repeat(50)}`, 40), '…')
  assert.equal(at('word word word', 7), 'word wo…')
  assert.ok(at('😀'.repeat(1_000), 999).isWellFormed())
})
