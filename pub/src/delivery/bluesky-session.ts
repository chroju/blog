import type { Env } from '../env.ts'
import { isRecord } from '../http.ts'
import { isFetchableUrl } from '../url.ts'
import { type Reply, type SendOptions, errorCode, failure, field, isOk, send } from './http.ts'
import { loadState, saveState } from './store.ts'
import { DeliveryError } from './types.ts'

const STATE_KEY = 'bluesky.session'

interface Session {
  /** 設定が変わったら使わないよう、作成時の設定も残す */
  service: string
  identifier: string
  did: string
  accessJwt: string
  refreshJwt: string
  pds: string
}

/** 認証付きで PDS を呼ぶ。createSession は1日300回までなので、セッションを D1 に残して使い回す */
export class BlueskyClient {
  private readonly env: Env
  private readonly signal: AbortSignal
  private readonly service: string
  private session: Session | undefined
  private renewing: Promise<Session> | undefined

  constructor(env: Env, signal: AbortSignal) {
    this.env = env
    this.signal = signal
    this.service = (env.BLUESKY_SERVICE || 'https://bsky.social').replace(/\/+$/, '')
  }

  async did(): Promise<string> {
    return (await this.current()).did
  }

  async call(method: string, init: RequestInit & { headers?: Record<string, string> }, options: Partial<SendOptions> = {}): Promise<Reply> {
    const attempt = async (session: Session) =>
      send(
        `Bluesky ${/\.(\w+)(?:\?|$)/.exec(method)?.[1]}`,
        `${session.pds}/xrpc/${method}`,
        { ...init, headers: { ...init.headers, Authorization: `Bearer ${session.accessJwt}` } },
        { signal: this.signal, ...options }
      )
    const session = await this.current()
    const reply = await attempt(session)
    if (!isAuthFailure(reply)) return reply
    // 認証で拒否された要求は処理されていないため、作成の要求でもそのまま送り直せる
    return attempt(await this.renew(session))
  }

  private async current(): Promise<Session> {
    this.session ??= (await this.load()) ?? (await this.login())
    return this.session
  }

  private async load(): Promise<Session | undefined> {
    const session = (await loadState(this.env.DB, STATE_KEY)) as Session | undefined
    return session?.service === this.service && session.identifier === this.env.BLUESKY_IDENTIFIER ? session : undefined
  }

  /** 打ち切ったサムネイルの送信と投稿が重なっても、更新は1回にする。別々に更新すると、互いのトークンを無効にし得る */
  private async renew(expired: Session): Promise<Session> {
    if (this.session && this.session !== expired) return this.session
    this.renewing ??= (async () => (await this.refresh(expired)) ?? (await this.login()))()
    try {
      this.session = await this.renewing
      return this.session
    } finally {
      this.renewing = undefined
    }
  }

  private async refresh(session: Session): Promise<Session | undefined> {
    try {
      const reply = await this.post('refreshSession', { headers: { Authorization: `Bearer ${session.refreshJwt}` } })
      return isOk(reply) ? await this.store(reply, session.pds) : undefined
    } catch (error) {
      if (error instanceof DeliveryError) return undefined
      throw error
    }
  }

  private async login(): Promise<Session> {
    const reply = await this.post('createSession', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: this.env.BLUESKY_IDENTIFIER, password: this.env.BLUESKY_APP_PASSWORD }),
    })
    if (!isOk(reply)) throw failure('Bluesky createSession', reply)
    return this.store(reply, this.service)
  }

  private post(name: string, init: RequestInit): Promise<Reply> {
    return send(`Bluesky ${name}`, `${this.service}/xrpc/com.atproto.server.${name}`, { ...init, method: 'POST' }, { signal: this.signal })
  }

  private async store({ body }: Reply, fallbackPds: string): Promise<Session> {
    const did = field(body, 'did')
    const accessJwt = field(body, 'accessJwt')
    const refreshJwt = field(body, 'refreshJwt')
    if (!did || !accessJwt || !refreshJwt) throw new DeliveryError('retryable', 'Bluesky のセッションの応答が不正です')
    const session: Session = {
      service: this.service,
      identifier: this.env.BLUESKY_IDENTIFIER!,
      did,
      accessJwt,
      refreshJwt,
      pds: pdsEndpoint(body) ?? fallbackPds,
    }
    try {
      await saveState(this.env.DB, STATE_KEY, session)
    } catch {
      // 保存できなくても今回の配信には使える。トークンが漏れないよう、例外の内容は記録しない
      console.error(JSON.stringify({ event: 'delivery.session_not_saved', target: 'bluesky' }))
    }
    return session
  }
}

/** 期限切れは 400 ExpiredToken で返る。鍵の変更などで無効になったものも作り直す */
function isAuthFailure(reply: Reply): boolean {
  return reply.status === 401 || (reply.status === 400 && ['ExpiredToken', 'InvalidToken'].includes(errorCode(reply) ?? ''))
}

function pdsEndpoint(body: unknown): string | undefined {
  const didDoc = isRecord(body) ? body.didDoc : undefined
  const services: unknown[] = isRecord(didDoc) && Array.isArray(didDoc.service) ? didDoc.service : []
  const endpoint = field(services.find((service) => field(service, 'id')?.endsWith('#atproto_pds')), 'serviceEndpoint')
  if (!endpoint || !URL.canParse(endpoint)) return undefined
  const url = new URL(endpoint)
  return url.protocol === 'https:' && isFetchableUrl(url) ? url.origin : undefined
}
