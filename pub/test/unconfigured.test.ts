import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertError, mockNetwork, startPub } from './helper.ts'

mockNetwork()
const pub = startPub({ secrets: { BLUESKY_APP_PASSWORD: '', PLEROMA_ACCESS_TOKEN: '' } })

test('認証情報のない配信先は一覧に出さず、指定も受け付けない', async () => {
  assert.deepEqual(await (await pub.authed('/pub/micropub?q=syndicate-to')).json(), { 'syndicate-to': [] })
  await assertError(await pub.create({ content: ['x'], 'mp-syndicate-to': ['bluesky'] }), 400)
  // 受け付けてしまうと、設定した後に同じ記事を通知できない
  await assertError(await pub.postJson('/pub/announce', { url: 'https://chroju.dev/blog/a', title: 'a' }), 503, 'temporarily_unavailable')
  assert.equal(await pub.count('announcements'), 0)
})
