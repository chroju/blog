import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { cardOf, compose, linkFacets, linkify, plainText } from '../src/delivery/compose.ts'
import { parseRetryAfter, send } from '../src/delivery/http.ts'
import { shrinkImage } from '../src/delivery/photos.ts'
import { DeliveryError, type SyndicationItem } from '../src/delivery/types.ts'
import type { PostProperties, PostType } from '../src/types.ts'
import { mockNetwork } from './helper.ts'

const network = mockNetwork()
const PERMALINK = 'https://chroju.dev/pub/3222222222222'
/** Bluesky での表示 */
const SHORT_PERMALINK = 'chroju.dev/pub/32222222...'
const BLUESKY = { graphemes: 300, bytes: 3000, shortenLinks: true }
const PLEROMA = { graphemes: 5000, bytes: Infinity, shortenLinks: false }

function post(type: PostType, properties: Partial<PostProperties>): SyndicationItem {
  const published = '2026-01-01T00:00:00+09:00'
  return {
    kind: 'post',
    url: PERMALINK,
    post: { id: '3222222222222', type, properties: { published: [published], ...properties }, published, publishedAt: 0, createdAt: 0, updatedAt: 0, deletedAt: null },
  }
}
const note = (content: string) => post('note', { content: [content] })
const cite = (properties: { name?: [string]; url?: [string] }) => [{ type: ['h-cite'] as ['h-cite'], properties }] as [any]
const graphemes = (text: string) => [...new Intl.Segmenter('ja').segment(text)].length
const linked = (text: string, facets: ReturnType<typeof linkFacets>) =>
  facets.map(({ index, features }) => [Buffer.from(text).subarray(index.byteStart, index.byteEnd).toString(), features[0].uri])

describe('文面', () => {
  test('上限以内の本文はそのまま使う', () => {
    assert.equal(plainText(compose(note('あ'.repeat(300)), BLUESKY)), 'あ'.repeat(300))
  })

  for (const [label, unit] of [
    ['日本語', 'あ'],
    ['絵文字', '😀'],
    ['ZWJ でつないだ絵文字', '👩‍👩‍👧‍👦'],
    ['結合文字', 'か\u3099'],
  ] as const) {
    test(`${label}を書記素の途中で切らず、パーマリンクを付ける`, () => {
      const text = plainText(compose(note(unit.repeat(500)), BLUESKY))
      const body = text.slice(0, text.indexOf('…'))
      assert.equal(body.replaceAll(unit, ''), '')
      assert.ok(text.endsWith(`…\n${SHORT_PERMALINK}`))
      assert.ok(graphemes(text) <= 300 && Buffer.byteLength(text) <= 3000)
      // どちらかの上限の直前まで使う
      assert.ok(graphemes(text) === 300 || Buffer.byteLength(text) + Buffer.byteLength(unit) > 3000)
    })
  }

  test('切り詰めで URL を途中で切らない', () => {
    const text = plainText(compose(note(`${'あ'.repeat(260)} https://example.com/long ${'い'.repeat(100)}`), BLUESKY))
    assert.equal(text, `${'あ'.repeat(260)}…\n${SHORT_PERMALINK}`)
  })

  test('対象のある投稿は、コメント、タイトル、URL の順にする', () => {
    const item = post('bookmark', { content: ['感想'], 'bookmark-of': cite({ name: ['題'], url: ['https://example.com/a'] }) })
    assert.equal(plainText(compose(item, PLEROMA)), '感想\n\n題 https://example.com/a')
    assert.deepEqual(cardOf(item), { uri: 'https://example.com/a', title: '題', description: '' })
  })

  test('長いコメントは切り詰め、対象とパーマリンクを残す', () => {
    const item = post('read', { content: ['長'.repeat(500)], 'read-of': cite({ name: ['題'.repeat(500)], url: ['https://example.com/a'] }) })
    const text = plainText(compose(item, BLUESKY))
    assert.equal(graphemes(text), 300)
    assert.match(text, new RegExp(`^長+…\n${SHORT_PERMALINK}\n\n題{99}… example.com/a$`))
  })

  test('コメントがなければ、長いタイトルだけを切り詰める', () => {
    const item = post('read', { 'read-of': cite({ name: ['題'.repeat(500)], url: ['https://example.com/a'] }) })
    const text = plainText(compose(item, BLUESKY))
    assert.match(text, /^題+… example\.com\/a$/)
    assert.equal(graphemes(text), 300)
  })

  test('URL のない書籍はパーマリンクを使い、二重に付けない', () => {
    const item = post('read', { content: ['面白い'], 'read-of': cite({ name: ['本'] }) })
    assert.equal(plainText(compose(item, BLUESKY)), `面白い\n\n本 ${SHORT_PERMALINK}`)
    assert.equal(cardOf(item)!.uri, PERMALINK)
    const long = post('read', { content: ['長'.repeat(500)], 'read-of': cite({ name: ['本'] }) })
    assert.equal(plainText(compose(long, BLUESKY)).split(SHORT_PERMALINK).length, 2)
  })

  test('対象がなければ、本文の最初の URL をカードにする', () => {
    const [first, second] = ['https://example.com/a?b=1', 'https://example.com/2']
    const item = note(`これ見て（${first}）。${second}`)
    assert.deepEqual(cardOf(item), { uri: first, title: 'example.com/a?b=1', description: '' })
    assert.deepEqual(cardOf(item, { title: '題', description: '説'.repeat(400) }), { uri: first, title: '題', description: `${'説'.repeat(299)}…` })
    assert.equal(cardOf(note('URL なし https:///x')), undefined)
    const bookmark = post('bookmark', { content: [`参考 ${second}`], 'bookmark-of': cite({ name: ['題'], url: [first] }) })
    assert.deepEqual(cardOf(bookmark, { title: '別の題', description: null }), { uri: first, title: '題', description: '' })
  })

  test('更新通知は「書きました」、タイトル、URL。概要はカードに入れる', () => {
    const url = 'https://chroju.dev/blog/ai_coding_2026'
    const announcement = (title: string): SyndicationItem => ({ kind: 'announcement', url, announcement: { id: 'x', url, title, summary: '概要', createdAt: 0 } })
    const segments = compose(announcement('記事'), BLUESKY)
    assert.equal(plainText(segments), '書きました\n\n記事 chroju.dev/blog/ai_codi...')
    assert.deepEqual(linked(plainText(segments), linkFacets(segments)), [['chroju.dev/blog/ai_codi...', url]])
    assert.equal(plainText(compose(announcement('記事'), PLEROMA)), `書きました\n\n記事 ${url}`)
    assert.deepEqual(cardOf(announcement('記事')), { uri: url, title: '記事', description: '概要' })
    const long = plainText(compose(announcement('題'.repeat(500)), BLUESKY))
    assert.match(long, /^書きました\n\n題+… chroju\.dev\/blog\/ai_codi\.\.\.$/)
    assert.equal(graphemes(long), 300)
  })

  test('載せられない画像があればパーマリンクを付ける', () => {
    assert.equal(plainText(compose(post('photo', { content: ['散歩'] }), BLUESKY, true)), `散歩\n${SHORT_PERMALINK}`)
    assert.equal(plainText(compose(post('photo', {}), BLUESKY, true)), SHORT_PERMALINK)
    assert.equal(plainText(compose(post('photo', {}), BLUESKY)), '')
    assert.equal(cardOf(post('photo', {})), undefined)
  })
})

test('対象の URL が長くて収まらなければパーマリンクを使い、どの上限でも超えない', () => {
  const link = `https://example.com/${'a'.repeat(300)}`
  const limits = (max: number) => ({ graphemes: max, bytes: Infinity, shortenLinks: false })
  const item = post('bookmark', { content: ['感想'], 'bookmark-of': cite({ name: ['題'], url: [link] }) })
  assert.equal(plainText(compose(item, limits(200))), `感想\n\n題 ${PERMALINK}`)
  for (const content of [undefined, '感'.repeat(400)]) {
    for (const omitted of [false, true]) {
      const long = post('bookmark', { ...(content && { content: [content] as [string] }), 'bookmark-of': cite({ name: ['題'.repeat(400)], url: [link] }) })
      for (let max = PERMALINK.length; max <= 900; max++) {
        const text = plainText(compose(long, limits(max), omitted))
        assert.ok(graphemes(text) <= max, `${max}: ${graphemes(text)}`)
        assert.ok(text.includes(PERMALINK) || text.includes(link))
      }
    }
  }
})

describe('リンク', () => {
  test('日本語に続くリンクの位置を UTF-8 のバイト数で表す', () => {
    const segments = compose(note('日本語😀 https://example.com/a?b=1を見て（https://example.org/x_(y)）。'), BLUESKY)
    const facets = linkFacets(segments)
    assert.equal(facets[0]!.index.byteStart, 14)
    assert.deepEqual(linked(plainText(segments), facets), [
      ['example.com/a?b=1', 'https://example.com/a?b=1'],
      ['example.org/x_(y)', 'https://example.org/x_(y)'],
    ])
  })

  test('文末の記号と閉じ括弧を含めない', () => {
    const links = (text: string) => linkify(text).flatMap(({ link }) => link ?? [])
    assert.deepEqual(links('(see https://example.com/a). http://example.com!? https:// x'), ['https://example.com/a', 'http://example.com'])
  })

  test('ホスト名のない URL はリンクにしない', () => {
    for (const text of ['https:///foo', 'http://?a', 'https://#x', 'https://', 'https://.example/']) {
      assert.deepEqual(linkify(text).filter(({ link }) => link), [], text)
    }
  })

  test('括弧は対応する組を数えて、余分な閉じ括弧だけを外す', () => {
    const link = (text: string) => linkify(text)[0]!.link
    assert.equal(link('https://example.com/a_(b))'), 'https://example.com/a_(b)')
    assert.equal(link('https://example.com/a_(b)_(c)).'), 'https://example.com/a_(b)_(c)')
    assert.equal(link('https://example.com/a[1]].'), 'https://example.com/a[1]')
    assert.equal(link('https://example.com/a)b'), 'https://example.com/a)b')
  })

  test('記号が長く続いても短時間で終わる', () => {
    const started = performance.now()
    for (const tail of [')', '.', ']', '(', ').']) linkify(`https://example.com/${tail.repeat(500_000 / tail.length)}`)
    // 1文字ずつ文字列を作り直す実装では数秒かかる
    assert.ok(performance.now() - started < 500)
  })

  test('長い URL は Bluesky でだけ表示を縮め、リンク先は変えない', () => {
    const url = `https://example.com/${'a'.repeat(400)}`
    const segments = compose(note(`見た ${url}`), BLUESKY)
    const text = plainText(segments)
    assert.equal(text, `見た example.com/${'a'.repeat(12)}...`)
    assert.deepEqual(linked(text, linkFacets(segments)).map(([, uri]) => uri), [url])
    assert.equal(plainText(compose(note(url), PLEROMA)), url)
  })
})

describe('要求', () => {
  test('Retry-After は秒数と日時に対応し、不正な値は無視する', () => {
    assert.equal(parseRetryAfter('120'), 120_000)
    assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:01:00 GMT', Date.UTC(2026, 0, 1)), 60_000)
    assert.equal(parseRetryAfter('Thu, 01 Jan 2026 00:00:00 GMT', Date.UTC(2026, 0, 2)), 0)
    assert.equal(parseRetryAfter('x'), undefined)
    assert.equal(parseRetryAfter('99999999'), 24 * 3_600_000)
  })

  test('応答しない相手を期限で打ち切り、作成の要求だけを結果不明にする', async () => {
    // 差し替えた fetch は signal を見ないため、signal に従う fetch を使う
    const fetch = globalThis.fetch
    globalThis.fetch = (_input, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))
    // 待つものがタイマーだけだと、Node.js が先に終了する
    const alive = setInterval(() => {}, 1_000)
    try {
      for (const creates of [true, false]) {
        await assert.rejects(send('X', 'https://example.com/?secret=1', {}, { signal: AbortSignal.timeout(20), creates }), (error: DeliveryError) => {
          assert.deepEqual([error.message, error.kind, error.uncertain], ['X: タイムアウトしました', 'retryable', creates])
          return true
        })
      }
    } finally {
      clearInterval(alive)
      globalThis.fetch = fetch
    }
  })

  test('通信の失敗では、例外の文言を引き継がない', async () => {
    network.respond(() => {
      throw new Error('secret')
    })
    const options = { signal: AbortSignal.timeout(5_000), creates: true }
    await assert.rejects(send('X', 'https://example.com/', {}, options), { message: 'X: 通信に失敗しました', uncertain: true })
  })

  test('転送を追わず、転送先に認証情報を渡さない', async () => {
    let redirect: string | undefined
    network.respond((_url, init) => {
      redirect = init.redirect
      return new Response(null, { status: 302, headers: { Location: 'https://other.example/' } })
    })
    assert.equal((await send('X', 'https://example.com/', {}, { signal: AbortSignal.timeout(5_000) })).status, 302)
    assert.equal(redirect, 'manual')
  })

  test('期限を過ぎていれば送らない', async () => {
    network.respond(() => new Response('{}'))
    await assert.rejects(send('X', 'https://example.com/', {}, { signal: AbortSignal.abort(), creates: true }), { uncertain: false })
    assert.deepEqual(network.requests, [])
  })
})

test('どの設定でも収まらない画像は恒久的なエラーにする', async () => {
  const sizes = [500, 300, 100]
  const images = (outputs: number[]) =>
    ({
      input: () => ({
        transform: () => ({ output: async () => ({ image: () => new Response(new Uint8Array(outputs.shift()!)).body }) }),
      }),
    }) as unknown as ImagesBinding
  const signal = AbortSignal.timeout(5_000)
  assert.equal((await shrinkImage(images([...sizes]), new Uint8Array(1000), 300, signal)).length, 300)
  assert.equal((await shrinkImage(images([]), new Uint8Array(300), 300, signal)).length, 300)
  await assert.rejects(shrinkImage(images([...sizes]), new Uint8Array(1000), 50, signal), { kind: 'permanent', message: /50 バイト以下に縮小/ })
})

