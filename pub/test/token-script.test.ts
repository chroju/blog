import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { type TestContext, test } from 'node:test'
import { type Entry, run } from '../scripts/token.ts'
import { UsageError } from '../scripts/wrangler.ts'

function setup(t: TestContext, { registered = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-token-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const file = path.join(dir, 'config', 'tokens.json')
  const state = { secret: undefined as string | undefined, output: '', fail: false }
  return {
    file,
    state,
    secret: () => JSON.parse(state.secret!) as Entry[],
    run(...args: string[]) {
      state.output = ''
      run(args, {
        file,
        log: (message) => (state.output += message),
        isRegistered: () => registered,
        register(value) {
          if (state.fail) throw new UsageError('失敗')
          state.secret = value
        },
      })
      return state.output
    },
  }
}

test('発行したトークンのハッシュを登録し、トークン自体は保存しない', (t) => {
  const cli = setup(t)
  const token = /^[0-9a-f]{64}$/m.exec(cli.run('add', 'admin', 'all'))![0]
  assert.deepEqual(cli.secret(), [
    {
      name: 'admin',
      sha256: createHash('sha256').update(token).digest('hex'),
      scopes: ['create', 'update', 'delete', 'media', 'read', 'deliver', 'announce'],
    },
  ])
  const saved = fs.readFileSync(cli.file, 'utf8')
  assert.deepEqual(JSON.parse(saved), cli.secret())
  assert.ok(!saved.includes(token))
  assert.equal(fs.statSync(cli.file).mode & 0o777, 0o600)
})

test('追加と削除で、ほかのトークンを変えない', (t) => {
  const cli = setup(t)
  cli.run('add', 'admin', 'all')
  const [admin] = cli.secret()
  cli.run('add', 'android', 'create,media')
  assert.deepEqual(cli.secret()[0], admin)
  assert.deepEqual(cli.secret()[1]!.scopes, ['create', 'media'])
  assert.match(cli.run('list'), /^android: create, media$/m)
  cli.run('remove', 'android')
  assert.deepEqual(cli.secret(), [admin])
})

test('登録に失敗したら、手元の一覧も変えない', (t) => {
  const cli = setup(t)
  cli.run('add', 'admin', 'all')
  const before = fs.readFileSync(cli.file, 'utf8')
  cli.state.fail = true
  assert.throws(() => cli.run('add', 'android', 'create'), UsageError)
  assert.equal(cli.state.output, '')
  assert.equal(fs.readFileSync(cli.file, 'utf8'), before)
  assert.deepEqual(fs.readdirSync(path.dirname(cli.file)), ['tokens.json'])
})

test('ほかの環境で登録済みなら、reset するまで上書きしない', (t) => {
  const cli = setup(t, { registered: true })
  assert.throws(() => cli.run('add', 'admin', 'all'), /登録済み/)
  assert.equal(cli.state.secret, undefined)
  cli.run('reset')
  assert.deepEqual(cli.secret(), [])
  cli.run('add', 'admin', 'all')
  assert.equal(cli.secret().length, 1)
})

test('誤った指定では何も登録しない', (t) => {
  const cli = setup(t)
  for (const args of [[], ['add'], ['add', 'x'], ['add', 'x', 'crate'], ['add', 'x', ''], ['add', '', 'all'], ['remove', 'x'], ['toString'], ['list', 'x']]) {
    assert.throws(() => cli.run(...args), UsageError, args.join(' '))
  }
  assert.equal(cli.state.secret, undefined)
  cli.run('add', 'admin', 'all')
  assert.throws(() => cli.run('add', 'admin', 'create'), /すでにあります/)
})
