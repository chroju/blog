import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Scope } from '../src/auth.ts'

// Pub のトークンを発行し、Secret PUB_TOKENS に登録する。使い方は docs/pub/usage.md を参照。
// Secret は読み出せないため、登録済みの一覧（名前、ハッシュ、scope）を手元のファイルに置く。
// トークン自体は、発行したときに1度表示するだけで、どこにも保存しない

export interface Entry {
  name: string
  sha256: string
  scopes: string[]
}

export interface Deps {
  /** 登録済みの一覧を置くファイル */
  file: string
  log(message: string): void
  /** PUB_TOKENS が本番に登録されているか */
  isRegistered(): boolean
  /** PUB_TOKENS を登録する。失敗したら例外を投げる */
  register(value: string): void
}

export class UsageError extends Error {}

const SCOPES = Object.keys({
  create: true,
  update: true,
  delete: true,
  media: true,
  read: true,
  deliver: true,
  announce: true,
} satisfies Record<Scope, true>)

const USAGE = `使い方:
  npm run pub:token list                    登録済みのトークンの一覧
  npm run pub:token add <名前> <scope,...>  発行して登録（scope の all はすべて）
  npm run pub:token remove <名前>           無効にする
  npm run pub:token reset                   すべて無効にして、最初からやり直す

scope: ${SCOPES.join(', ')}`

export function run(args: string[], deps: Deps): void {
  const [command, name, scopeList] = args
  const expected = { list: 1, add: 3, remove: 2, reset: 1 }[command ?? '']
  if (args.length !== expected) throw new UsageError(USAGE)

  if (command === 'reset') {
    save([], deps)
    deps.log('すべてのトークンを無効にしました。')
    return
  }

  const entries = load(deps)
  if (command === 'list') {
    deps.log(entries.map((entry) => `${entry.name}: ${entry.scopes.join(', ')}`).join('\n') || '登録済みのトークンはありません。')
    return
  }

  const exists = entries.some((entry) => entry.name === name)
  if (command === 'remove') {
    if (!exists) throw new UsageError(`「${name}」というトークンはありません。`)
    save(entries.filter((entry) => entry.name !== name), deps)
    deps.log(`「${name}」を無効にしました。`)
    return
  }

  if (!name || exists) throw new UsageError(name ? `「${name}」はすでにあります。別の名前にするか、先に remove してください。` : USAGE)
  const scopes = parseScopes(scopeList!)
  const token = randomBytes(32).toString('hex')
  save([...entries, { name, sha256: createHash('sha256').update(token).digest('hex'), scopes }], deps)
  deps.log(`「${name}」を登録しました（${scopes.join(', ')}）。
トークンは次の値です。もう表示できないので、パスワードマネージャーに保存してください。

${token}
`)
}

function parseScopes(list: string): string[] {
  if (list === 'all') return SCOPES
  const scopes = [...new Set(list.split(','))]
  const unknown = scopes.filter((scope) => !SCOPES.includes(scope))
  if (unknown.length > 0) throw new UsageError(`scope が正しくありません: ${unknown.join(', ')}\n\n${USAGE}`)
  return scopes
}

function load({ file, isRegistered }: Deps): Entry[] {
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')) as Entry[]
  // 一覧がないまま登録すると、ほかの環境で登録したトークンをすべて消してしまう
  if (isRegistered()) {
    throw new UsageError(`PUB_TOKENS は登録済みですが、この環境に一覧がありません。
登録した環境から ${file} をコピーしてください。
見つからなければ npm run pub:token reset で、すべてのトークンを無効にしてやり直せます。`)
  }
  return []
}

function save(entries: Entry[], { file, register }: Deps): void {
  // 登録した後に保存で失敗して一覧が食い違わないよう、先に書き込めることを確かめる
  const temporary = `${file}.tmp`
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(temporary, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 })
  try {
    register(JSON.stringify(entries))
  } catch (error) {
    fs.rmSync(temporary)
    throw error
  }
  fs.renameSync(temporary, file)
}

function wrangler(args: string[], input?: string) {
  return spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args, '-c', 'pub/wrangler.jsonc'], {
    cwd: path.join(import.meta.dirname, '../..'),
    encoding: 'utf8',
    input,
  })
}

function wranglerError(result: ReturnType<typeof wrangler>): UsageError {
  return new UsageError(`${result.stdout}${result.stderr}
wrangler の実行に失敗しました。原因は上の表示にあります。
- ログインしていなければ、npx wrangler login を実行してからやり直してください。
- 複数のアカウントが表示されたら、環境変数 CLOUDFLARE_ACCOUNT_ID にブログのアカウント ID を設定してください。`)
}

if (process.argv[1] === import.meta.filename) {
  try {
    run(process.argv.slice(2), {
      file: path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'chroju-dev-pub', 'tokens.json'),
      log: console.log,
      isRegistered() {
        const result = wrangler(['secret', 'list'])
        if (result.status === 0) return (JSON.parse(result.stdout) as { name: string }[]).some(({ name }) => name === 'PUB_TOKENS')
        // 最初のデプロイの前は Worker がない
        if (/Worker "[^"]+" not found/.test(result.stdout + result.stderr)) return false
        throw wranglerError(result)
      },
      register(value) {
        // Worker がなければ、wrangler が空の Worker を作ってから登録する
        const result = wrangler(['secret', 'put', 'PUB_TOKENS'], value)
        if (result.status !== 0) throw wranglerError(result)
      },
    })
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    console.error(error.message)
    process.exitCode = 1
  }
}
