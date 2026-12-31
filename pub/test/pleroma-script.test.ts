import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import { run } from '../scripts/pleroma.ts'
import { UsageError } from '../scripts/wrangler.ts'

const BASE = 'https://pleroma.example'
const SCOPE = 'read:accounts read:statuses read:media write:statuses write:media'

function setup(t: TestContext, { token = {}, code = 'the-code' }: { token?: object; code?: string } = {}) {
  const requests: { url: string; form: Record<string, string>; authorization: string | null }[] = []
  const state = { output: '', secrets: undefined as Record<string, string> | undefined }
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error')
    requests.push({
      url: input,
      form: Object.fromEntries((init.body as URLSearchParams | undefined) ?? []),
      authorization: new Headers(init.headers).get('Authorization'),
    })
    if (input === `${BASE}/api/v1/apps`) return Response.json({ client_id: 'id', client_secret: 'secret' })
    if (input === `${BASE}/oauth/token`) return Response.json({ access_token: 'the-token', scope: SCOPE, expires_in: 3_153_600_000, ...token })
    if (input === `${BASE}/api/v1/accounts/verify_credentials`) return Response.json({ acct: 'chroju' })
    return new Response('Not Found', { status: 404 })
  })
  return {
    requests,
    state,
    run: (...args: string[]) =>
      run(args, {
        log: (message) => (state.output += message),
        ask: async () => code,
        register: (secrets) => (state.secrets = secrets),
      }),
  }
}

test('アプリの登録、許可、トークンの取得を行い、Secret に登録する', async (t) => {
  const cli = setup(t)
  await cli.run(`${BASE}/`)
  assert.deepEqual(cli.state.secrets, { PLEROMA_BASE_URL: BASE, PLEROMA_ACCESS_TOKEN: 'the-token' })

  const authorize = new URL(/https:\S+/.exec(cli.state.output)![0])
  assert.equal(authorize.pathname, '/oauth/authorize')
  assert.deepEqual(Object.fromEntries(authorize.searchParams), {
    response_type: 'code',
    client_id: 'id',
    redirect_uri: 'urn:ietf:wg:oauth:2.0:oob',
    scope: SCOPE,
  })
  assert.equal(cli.requests[0]!.form.scopes, SCOPE)
  assert.deepEqual(cli.requests[1]!.form, {
    grant_type: 'authorization_code',
    client_id: 'id',
    redirect_uri: 'urn:ietf:wg:oauth:2.0:oob',
    client_secret: 'secret',
    code: 'the-code',
  })
  assert.equal(cli.requests[2]!.authorization, 'Bearer the-token')
  assert.match(cli.state.output, /chroju のトークンを登録しました/)
  assert.doesNotMatch(cli.state.output, /the-token|期限/)
})

test('有効期間が短ければ知らせる', async (t) => {
  const cli = setup(t, { token: { expires_in: 600_000 } })
  await cli.run(BASE)
  assert.match(cli.state.output, /約6日で期限が切れます/)
})

test('コードがない、権限が足りない、トークンがないときは登録しない', async (t) => {
  for (const options of [{ code: ' ' }, { token: { scope: 'read write:statuses' } }, { token: { access_token: undefined } }]) {
    const cli = setup(t, options)
    await assert.rejects(cli.run(BASE), UsageError)
    assert.equal(cli.state.secrets, undefined)
    t.mock.restoreAll()
  }
})

test('インスタンスの URL でなければ、何も送らない', async (t) => {
  const cli = setup(t)
  for (const args of [[], ['pleroma.example'], ['http://pleroma.example'], [`${BASE}/users/chroju`], [BASE, 'x']]) {
    await assert.rejects(cli.run(...args), /使い方/)
  }
  assert.equal(cli.requests.length, 0)
})
