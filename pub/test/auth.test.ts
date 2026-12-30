import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CREATE_ONLY, NO_SCOPE, TOKEN, assertError, location, mockNetwork, startPub } from './helper.ts'

mockNetwork()
const pub = startPub()
const form = (fields: Record<string, string>, headers: Record<string, string> = {}) =>
  pub.request('/pub/micropub', { method: 'POST', body: new URLSearchParams(fields), headers })

test('トークンがなければ 401', async () => {
  for (const [method, path] of [
    ['GET', '/pub/micropub?q=config'],
    ['POST', '/pub/deliveries/3222222222222/retry'],
    ['GET', '/pub/deliveries'],
  ]) {
    await assertError(await pub.request(path!, { method: method! }), 401, 'unauthorized')
  }
  for (const path of ['/pub/micropub', '/pub/media', '/pub/announce']) {
    await assertError(await pub.request(path, { method: 'POST', body: new URLSearchParams({ content: 'x' }) }), 401, 'unauthorized')
  }
  assert.equal(await pub.count('posts'), 0)
})

test('クエリ文字列のトークンは受け付けない', async () => {
  await assertError(await pub.request(`/pub/micropub?q=config&access_token=${TOKEN}`), 401, 'unauthorized')
})

test('誤ったトークンは 403、Bearer 以外は 401', async () => {
  await assertError(await form({ content: 'x' }, { Authorization: 'Bearer wrong' }), 403, 'forbidden')
  await assertError(await form({ content: 'x', access_token: 'wrong' }), 403, 'forbidden')
  await assertError(await form({ content: 'x' }, { Authorization: `Basic ${TOKEN}` }), 401, 'unauthorized')
})

test('ヘッダーとボディのどちらのトークンでも投稿できるが、両方は 400', async () => {
  await location(await form({ content: 'header' }, { Authorization: `Bearer ${TOKEN}` }))
  const url = await location(await form({ content: 'body', access_token: TOKEN }))
  assert.equal('access_token' in (await pub.source(url)), false)
  await assertError(await form({ content: 'x', access_token: TOKEN }, { Authorization: `Bearer ${TOKEN}` }), 400)
})

test('scope が足りなければ 401 insufficient_scope', async () => {
  const url = await pub.created({ content: ['x'] })
  const post = (path: string, body: unknown, token: string) => pub.postJson(path, body, {}, token)
  const insufficient = (response: Response) => assertError(response, 401, 'insufficient_scope')
  await insufficient(await post('/pub/micropub', { type: ['h-entry'], properties: { content: ['x'] } }, NO_SCOPE))
  await insufficient(await post('/pub/micropub', { action: 'update', url, replace: { content: ['y'] } }, CREATE_ONLY))
  await insufficient(await post('/pub/micropub', { action: 'delete', url }, CREATE_ONLY))
  await insufficient(await post('/pub/micropub', { action: 'undelete', url }, CREATE_ONLY))
  await insufficient(await post('/pub/media', {}, CREATE_ONLY))
  await insufficient(await post('/pub/announce', { url: 'https://chroju.dev/blog/a', title: 'a' }, CREATE_ONLY))
  await insufficient(await pub.authed('/pub/deliveries', {}, CREATE_ONLY))
  await insufficient(await pub.authed('/pub/deliveries/3222222222222/retry', { method: 'POST' }, CREATE_ONLY))
  await insufficient(await pub.authed('/pub/micropub?q=source', {}, CREATE_ONLY))
  assert.equal((await pub.authed('/pub/micropub?q=config', {}, NO_SCOPE)).status, 200)
  assert.equal((await pub.authed('/pub/micropub?q=syndicate-to', {}, NO_SCOPE)).status, 200)
})
