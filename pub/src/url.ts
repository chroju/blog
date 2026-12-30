import { badRequest } from './http.ts'

const LOCAL_SUFFIXES = ['localhost', 'local', 'localdomain', 'internal', 'intranet', 'lan', 'home', 'corp', 'private', 'home.arpa']

/** 公開されたホスト名（IP アドレスやローカルの名前でない）か。URL が正規化した後の hostname を渡す */
export function isPublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  // 10進や16進の IPv4 表記は URL が 127.0.0.1 の形に正規化する。IPv6 は [ ] で囲まれる
  if (host.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(host)) return false
  if (!host.includes('.')) return false
  return !LOCAL_SUFFIXES.some((suffix) => host.endsWith(`.${suffix}`))
}

/** Worker から取得してよい URL か（SSRF 対策）。転送のたびに確認する */
export function isFetchableUrl(url: URL): boolean {
  return (
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    isPublicHostname(url.hostname)
  )
}

/** `api-key`、`apiKey`、`API_KEY` を同じ名前として比べる */
function isSensitiveParam(name: string): boolean {
  const n = name.toLowerCase().replace(/[^a-z0-9]/g, '')
  return (
    n.startsWith('xamz') ||
    n.startsWith('xgoog') ||
    /(?:token|password|passwd|secret|signature|apikey|accesskey|accesskeyid|sessionid|sessid)$/.test(n) ||
    ['sig', 'jwt', 'pwd', 'auth', 'authkey', 'credential', 'credentials'].includes(n)
  )
}

function isTrackingParam(name: string): boolean {
  const n = name.toLowerCase()
  return n.startsWith('utm_') || n === 'fbclid' || n === 'gclid'
}

function paramNames(query: string): string[] {
  return [...new URLSearchParams(query).keys()]
}

/**
 * 公開する URL を検証し、計測用のパラメータを除いて返す。
 * 認証情報らしい URL は、一部を削ると壊れた URL を記録することになるため拒否する。
 */
export function normalizePublicUrl(raw: string, label: string): string {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw badRequest(`${label} の URL が正しくありません`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw badRequest(`${label} の URL は http か https にしてください`)
  if (url.username || url.password) throw badRequest(`${label} の URL にユーザー名やパスワードを含めないでください`)
  if (!isPublicHostname(url.hostname)) throw badRequest(`${label} の URL に公開されていないホストが指定されています`)

  // OAuth の implicit flow のように、フラグメントに認証情報が入ることもある
  const fragment = url.hash.slice(1)
  // ただし #access-token のような見出しへのリンクは値を持たないので対象外
  const fragmentParams = fragment.slice(fragment.indexOf('?') + 1).split('&').filter((part) => part.includes('='))
  const names = [...paramNames(url.search), ...fragmentParams.flatMap(paramNames)]
  if (names.some(isSensitiveParam)) throw badRequest(`${label} の URL に認証情報らしいパラメータが含まれています`)

  // searchParams で消すと残りのパラメータの表記まで変わるため、元の文字列のまま間引く
  if (url.search) {
    url.search = url.search
      .slice(1)
      .split('&')
      .filter((part) => !paramNames(part).some(isTrackingParam))
      .join('&')
  }
  return url.href
}
