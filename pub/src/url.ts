import { badRequest } from './http.ts'

const MAX_URL_LENGTH = 2048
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

/** 一覧のページ送りに使われる、秘密ではない token */
const PAGING_TOKENS = new Set(['pagetoken', 'nexttoken', 'nextpagetoken', 'ptoken'])

/** `api-key`、`apiKey`、`API_KEY` を同じ名前として比べる */
function plainName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** 名前だけでは決められない値が、人の書いた語ではなく発行された秘密らしいか。迷う長さなら秘密とみなす */
function looksOpaque(value: string): boolean {
  return /^[\x20-\x7e]{16,}$/.test(stripInvisible(value))
}

function isSensitiveParam(name: string, value: string): boolean {
  const n = plainName(name)
  if (PAGING_TOKENS.has(n)) return false
  // 会議などの session=12 と区別する
  if (n === 'session') return looksOpaque(value)
  // Google の API キー。key という名前だけでは一般的すぎる
  if (/^AIza[\w-]{10,}/.test(value)) return true
  return (
    n.startsWith('xamz') ||
    n.startsWith('xgoog') ||
    /(?:token|password|passwd|passphrase|secret|signature|apikey|privatekey|accesskey|accesskeyid|sessionid|sessid)$/.test(n) ||
    ['sig', 'jwt', 'pwd', 'auth', 'authkey', 'authorization', 'credential', 'credentials'].includes(n)
  )
}

/** 表示されない文字を挟んで検査をすり抜けられないよう、URL として調べる前に除く。空白と改行は残す */
function stripInvisible(value: string): string {
  return value.replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
}

const HTTP_URL = /https?:\S+/gi

/**
 * URL から認証情報らしいパラメータの名前を探す。スキームのない URL も調べられるよう、文字列のまま扱う。
 * パスの ;jsessionid= と、フラグメントも対象（OAuth の implicit flow）。ただし #access-token のような見出しは値を持たないので除く。
 * 転送先などとして値に入った URL は、1段だけ復号して調べる。
 */
function findCredential(url: string, nested = false): string | undefined {
  if (/^https?:[\\/]*[^\s\\/?#@\u0080-\uffff]*@/i.test(url)) return 'ユーザー名'
  if (/^(?!mailto:)(?:\/\/)?[^\s:/?#@]+:[^\s/?#@]+@[^\s/?#@]+\.[^\s/?#@]+/i.test(url)) return 'パスワード'
  const params = url
    .replace(/%3b/gi, ';')
    .split(/[?#&;]/)
    .slice(1)
    .filter((part) => part.includes('='))
    .flatMap((part) => [...new URLSearchParams(part)])
  const sensitive = params.find(([name, value]) => isSensitiveParam(name, value))
  if (sensitive) return sensitive[0]
  // code だけでは一般的すぎるが、state と揃い、値も秘密らしければ OAuth の認可コードとみなせる
  const has = (wanted: string, test: (value: string) => boolean = () => true) =>
    params.some(([name, value]) => plainName(name) === wanted && test(value))
  if (has('state') && has('code', looksOpaque)) return 'code'
  if (nested) return undefined
  for (const [, value] of params) {
    const text = stripInvisible(value).trim()
    for (const candidate of [text, ...(text.match(HTTP_URL) ?? [])]) {
      const found = findCredential(candidate, true)
      if (found) return found
    }
  }
  return undefined
}

function rejectCredential(found: string | undefined, label: string): void {
  if (found === undefined) return
  // 値は応答にもログにも出さない
  throw badRequest(`${label} の URL に認証情報らしい項目（${found.slice(0, 50)}）が含まれています`)
}

/** 公開する文章の中の http(s) の URL に、認証情報が含まれていないことを確かめる */
export function assertNoCredentials(text: string, label: string): void {
  for (const url of stripInvisible(text).match(HTTP_URL) ?? []) rejectCredential(findCredential(url), label)
}

/** タイトルのような1行の値を確かめる。全体がスキームのない URL の場合も対象にする */
export function assertNoCredentialsInLine(text: string, label: string): void {
  assertNoCredentials(text, label)
  const line = stripInvisible(text).trim()
  if (!/\s/.test(line)) rejectCredential(findCredential(line), label)
}

/**
 * "Re:" で始まる書名などを URL と誤認しないよう、`//` を伴うものと危険なスキームだけを URL とみなす。
 * "Data: A Love Story" のように、コロンの後に空白があれば題とみなす。
 */
export function looksLikeUrl(value: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:https?|javascript|data|vbscript|file|blob):\S)/i.test(stripInvisible(value).trim())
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
    url = new URL(stripInvisible(raw).trim())
  } catch {
    throw badRequest(`${label} の URL が正しくありません`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw badRequest(`${label} の URL は http か https にしてください`)
  if (url.username || url.password) throw badRequest(`${label} の URL にユーザー名やパスワードを含めないでください`)
  if (!isPublicHostname(url.hostname)) throw badRequest(`${label} の URL に公開されていないホストが指定されています`)

  rejectCredential(findCredential(url.href), label)

  // searchParams で消すと残りのパラメータの表記まで変わるため、元の文字列のまま間引く
  if (url.search) {
    url.search = url.search
      .slice(1)
      .split('&')
      .filter((part) => !paramNames(part).some(isTrackingParam))
      .join('&')
  }
  if (url.href.length > MAX_URL_LENGTH) throw badRequest(`${label} の URL が長すぎます（上限${MAX_URL_LENGTH}文字）`)
  return url.href
}
