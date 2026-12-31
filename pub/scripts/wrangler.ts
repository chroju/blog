import { spawnSync } from 'node:child_process'
import path from 'node:path'

/** 利用者が対処できる失敗。メッセージだけを表示する */
export class UsageError extends Error {}

export function wrangler(args: string[], input?: string) {
  return spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args, '-c', 'pub/wrangler.jsonc'], {
    cwd: path.join(import.meta.dirname, '../..'),
    encoding: 'utf8',
    input,
  })
}

export function wranglerError(result: ReturnType<typeof wrangler>): UsageError {
  return new UsageError(`${result.stdout}${result.stderr}
wrangler の実行に失敗しました。原因は上の表示にあります。
- ログインしていなければ、npx wrangler login を実行してからやり直してください。
- 複数のアカウントが表示されたら、環境変数 CLOUDFLARE_ACCOUNT_ID にブログのアカウント ID を設定してください。`)
}

export async function main(run: () => void | Promise<void>): Promise<void> {
  try {
    await run()
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    console.error(error.message)
    process.exitCode = 1
  }
}
