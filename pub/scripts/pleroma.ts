import readline from 'node:readline/promises'
import { UsageError, main, wrangler, wranglerError } from './wrangler.ts'

// Pleroma のアクセストークンを取得し、Secret に登録する。使い方は docs/pub/deploy.md を参照

// read は、結果が不明な配信が投稿済みかの確認と、画像の処理が終わったかの確認に使う
const SCOPES = ['read:accounts', 'read:statuses', 'read:media', 'write:statuses', 'write:media']
const REDIRECT_URI = 'urn:ietf:wg:oauth:2.0:oob'
const YEAR = 365 * 24 * 60 * 60

export interface Deps {
  log(message: string): void
  ask(question: string): Promise<string>
  /** Secret を登録する。失敗したら例外を投げる */
  register(secrets: Record<string, string>): void
}

export async function run(args: string[], { log, ask, register }: Deps): Promise<void> {
  const base = args.length === 1 ? parseBase(args[0]!) : undefined
  if (!base) throw new UsageError('使い方: npm run pub:pleroma https://<インスタンス>')

  const app = await request(`${base}/api/v1/apps`, {
    client_name: 'chroju-dev-pub',
    redirect_uris: REDIRECT_URI,
    scopes: SCOPES.join(' '),
  })
  const client = { client_id: text(app, 'client_id'), redirect_uri: REDIRECT_URI }

  log(`ブラウザで次の URL を開き、投稿に使うアカウントで許可してください。

${base}/oauth/authorize?${new URLSearchParams({ response_type: 'code', ...client, scope: SCOPES.join(' ') })}
`)
  const code = (await ask('表示されたコード: ')).trim()
  if (!code) throw new UsageError('コードが入力されなかったため、中止しました。')

  const issued = await request(`${base}/oauth/token`, {
    grant_type: 'authorization_code',
    ...client,
    client_secret: text(app, 'client_secret'),
    code,
  })
  const token = text(issued, 'access_token')
  const granted = typeof issued.scope === 'string' ? issued.scope.split(' ') : SCOPES
  const missing = SCOPES.filter((scope) => !granted.includes(scope) && !granted.includes(scope.split(':')[0]!))
  if (missing.length > 0) throw new UsageError(`必要な権限が許可されませんでした: ${missing.join(', ')}`)

  const account = await request(`${base}/api/v1/accounts/verify_credentials`, undefined, token)
  register({ PLEROMA_BASE_URL: base, PLEROMA_ACCESS_TOKEN: token })
  log(`${text(account, 'acct')} のトークンを登録しました。Pub から Pleroma に配信できます。`)
  if (typeof issued.expires_in === 'number' && issued.expires_in < YEAR) {
    log(`注意: このトークンは約${Math.floor(issued.expires_in / 86400)}日で期限が切れます。その前に、もう一度実行してください。`)
  }
}

function parseBase(value: string): string | undefined {
  const url = URL.parse(value)
  return url?.protocol === 'https:' && url.pathname === '/' && !url.search && !url.username ? url.origin : undefined
}

async function request(url: string, form?: Record<string, string>, token?: string): Promise<Record<string, unknown>> {
  let response: Response
  try {
    response = await fetch(url, {
      method: form ? 'POST' : 'GET',
      body: form && new URLSearchParams(form),
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      // 認証情報を別のサーバーに送らない
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })
  } catch (error) {
    const { message, cause } = error as Error
    throw new UsageError(`${url} に接続できませんでした: ${cause instanceof Error ? cause.message : message}`)
  }
  const body = await response.text()
  if (!response.ok) throw new UsageError(`${url} が ${response.status} を返しました: ${body.slice(0, 300)}`)
  try {
    return JSON.parse(body) as Record<string, unknown>
  } catch {
    throw new UsageError(`${url} の応答が JSON ではありません。URL が正しいか確かめてください。`)
  }
}

function text(body: Record<string, unknown>, key: string): string {
  const value = body?.[key]
  if (typeof value !== 'string' || !value) throw new UsageError(`Pleroma の応答に ${key} がありません。`)
  return value
}

if (process.argv[1] === import.meta.filename) {
  await main(async () => {
    const terminal = readline.createInterface({ input: process.stdin, output: process.stdout })
    try {
      await run(process.argv.slice(2), {
        log: console.log,
        ask: (question) => terminal.question(question),
        register(secrets) {
          const result = wrangler(['secret', 'bulk'], JSON.stringify(secrets))
          if (result.status !== 0) throw wranglerError(result)
        },
      })
    } finally {
      terminal.close()
    }
  })
}
