/**
 * binding と vars は wrangler.jsonc から生成した型、Secrets はここで宣言する。
 * Secrets は設定漏れがあり得るため、すべて省略可能として扱う。
 */
export interface Env extends Cloudflare.Env {
  /** `[{"name":"android","sha256":"<hex>","scopes":["create","media"]}]` */
  PUB_TOKENS?: string
  BLUESKY_IDENTIFIER?: string
  BLUESKY_APP_PASSWORD?: string
  /** セッションを作るサービス。省略すると "https://bsky.social" */
  BLUESKY_SERVICE?: string
  /** 例 "https://pleroma.example"（末尾スラッシュなし） */
  PLEROMA_BASE_URL?: string
  PLEROMA_ACCESS_TOKEN?: string
}
