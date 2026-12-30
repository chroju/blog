import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertError, idOf, mockNetwork, startPub } from './helper.ts'

mockNetwork()
const pub = startPub()

test('末尾スラッシュは、クエリを保って 301 で転送する', async () => {
  for (const [from, to] of [['/pub/?type=note', '/pub?type=note'], ['/pub/3222222222222/', '/pub/3222222222222'], ['/pub/micropub/', '/pub/micropub']]) {
    const response = await pub.request(from!)
    assert.equal(response.status, 301)
    assert.equal(new URL(response.headers.get('Location')!, 'http://x').href, `http://x${to}`)
  }
})

test('未知のパスは 404', async () => {
  for (const path of ['/pub/unknown', '/publications', '/pub/3222222222222', '/pub/media/unknown', '/pub/media/3222222222222', '/pub?type=unknown', '/pub?before=x']) {
    assert.equal((await pub.request(path)).status, 404, path)
  }
  await assertError(await pub.request('/pub/unknown', { method: 'POST' }), 404, 'not_found')
})

test('対応しないメソッドは Allow を付けて 405', async () => {
  for (const [method, path, allow] of [
    ['POST', '/pub', 'GET, HEAD'],
    ['DELETE', '/pub/micropub', 'GET, HEAD, POST'],
    ['GET', '/pub/media', 'POST'],
    ['GET', '/pub/announce', 'POST'],
    ['PUT', '/pub/3222222222222', 'GET, HEAD'],
    ['GET', '/pub/deliveries/3222222222222/retry', 'POST'],
  ]) {
    const response = await pub.request(path!, { method: method! })
    assert.equal(response.headers.get('Allow'), allow)
    await assertError(response, 405, 'method_not_allowed')
  }
})

test('HEAD は GET と同じ状態と見出しを、本文なしで返す', async () => {
  const response = await pub.request('/pub', { method: 'HEAD' })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('Content-Type')!, /^text\/html/)
  assert.equal(await response.text(), '')
})

test('一覧は種別と before で絞り込める', async () => {
  const note = await pub.created({ content: ['note-1'] })
  const read = await pub.created({ 'read-of': ['read-1'] })
  const text = async (path: string) => (await pub.request(path)).text()
  assert.match(await text('/pub?type=read'), /read-1/)
  assert.doesNotMatch(await text('/pub?type=read'), /note-1/)
  assert.match(await text(`/pub?before=${idOf(read)}`), /note-1/)
  assert.doesNotMatch(await text(`/pub?before=${idOf(note)}`), /read-1/)
  assert.doesNotMatch(await text('/pub/feed.xml?type=note'), /read-1/)
})

test('Cron を受け付ける', async () => {
  assert.equal((await pub.worker.scheduled({ cron: '*/15 * * * *' })).outcome, 'ok')
})
