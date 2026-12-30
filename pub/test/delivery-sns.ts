import { createHash } from 'node:crypto'
import type { mockNetwork } from './helper.ts'

export const DID = 'did:plc:tester'
export const SECRETS = {
  BLUESKY_APP_PASSWORD: 'secret-app-password',
  PLEROMA_ACCESS_TOKEN: 'secret-pleroma-token',
}

export interface Call {
  name: string
  url: string
  headers: Headers
  body: Buffer
  json: any
}

/** 要求ごとに割り込む。proceed を呼ぶと SNS 側の処理が行われる。undefined を返すと通常どおり応答する */
type Intercept = (name: string, proceed: () => Response, call: Call) => Response | undefined | Promise<Response | undefined>

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers })

/** Bluesky と Pleroma の、重複防止に関わる動作だけを再現する */
export class FakeSns {
  calls: Call[] = []
  intercept: Intercept = () => undefined
  /** rkey ごとの record */
  records = new Map<string, any>()
  statuses: any[] = []
  instance: unknown = { max_toot_chars: 5000, max_media_attachments: 4 }
  private access = ''
  private refresh = ''
  private issued = 0
  private idempotency = new Map<string, { status: number; body: unknown }>()
  private media = new Map<string, string>()

  constructor(network: ReturnType<typeof mockNetwork>) {
    network.respond(async (url, init) => {
      const { hostname, pathname } = new URL(url)
      if (!['bsky.social', 'pds.example', 'pleroma.example'].includes(hostname)) return new Response('', { status: 404 })
      const last = pathname.split('/').at(-1)!
      const body = await init.body()
      const isJson = init.headers.get('Content-Type') === 'application/json'
      const name = last.startsWith('com.atproto.')
        ? last.split('.').at(-1)!
        : pathname.startsWith('/api/v1/accounts/') && last === 'statuses'
          ? 'timeline'
          : pathname.startsWith('/api/v1/media/')
            ? 'mediaStatus'
            : last
      const call: Call = { name, url, headers: init.headers, body, json: isJson ? JSON.parse(body.toString()) : undefined }
      this.calls.push(call)
      const proceed = () => (hostname === 'pleroma.example' ? this.pleroma(call) : this.bluesky(call, hostname))
      return (await this.intercept(name, proceed, call)) ?? proceed()
    })
  }

  names(): string[] {
    return this.calls.map((call) => call.name)
  }

  count(name: string): number {
    return this.names().filter((each) => each === name).length
  }

  last(name: string): Call {
    return this.calls.findLast((call) => call.name === name)!
  }

  expireAccess(): void {
    this.access = 'expired'
  }

  expireAll(): void {
    this.access = this.refresh = 'expired'
  }

  /** 保持期間が過ぎた状態にする */
  forgetIdempotency(): void {
    this.idempotency.clear()
  }

  private session(): Response {
    this.issued++
    this.access = `secret-access-${this.issued}`
    this.refresh = `secret-refresh-${this.issued}`
    const service = [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' }]
    return reply({ did: DID, handle: 'example.test', accessJwt: this.access, refreshJwt: this.refresh, didDoc: { id: DID, service } })
  }

  private bluesky({ name, url, headers, body, json }: Call, hostname: string): Response {
    const token = headers.get('Authorization')?.replace('Bearer ', '')
    if (name === 'createSession' || name === 'refreshSession') {
      if (hostname !== 'bsky.social') return reply({ error: 'InvalidRequest' }, 400)
      const valid = name === 'createSession' ? json.password === SECRETS.BLUESKY_APP_PASSWORD : token === this.refresh
      if (valid) return this.session()
      return name === 'createSession' ? reply({ error: 'AuthenticationRequired' }, 401) : reply({ error: 'ExpiredToken' }, 400)
    }
    if (hostname !== 'pds.example') return reply({ error: 'InvalidRequest' }, 400)
    if (token !== this.access) return reply({ error: 'ExpiredToken', message: `Token has expired: ${token}` }, 400)
    if (name === 'uploadBlob') {
      const link = createHash('sha256').update(body).digest('hex')
      return reply({ blob: { $type: 'blob', ref: { $link: link }, mimeType: headers.get('Content-Type'), size: body.length } })
    }
    if (name === 'getRecord') {
      const record = this.records.get(new URL(url).searchParams.get('rkey')!)
      return record ? reply({ uri: 'at://x', cid: 'x', value: record }) : reply({ error: 'RecordNotFound' }, 400)
    }
    if (name === 'putRecord') {
      const { rkey, record, swapRecord } = json
      const current = this.records.get(rkey)
      if (current && JSON.stringify(current) !== JSON.stringify(record)) {
        if (swapRecord === null) return reply({ error: 'InvalidSwap', message: 'Record was at x' }, 400)
      }
      this.records.set(rkey, record)
      return reply({ uri: `at://${DID}/app.bsky.feed.post/${rkey}`, cid: 'x' })
    }
    return reply({ error: 'MethodNotImplemented' }, 501)
  }

  private pleroma({ name, url, headers, body, json }: Call): Response {
    if (headers.get('Authorization') !== `Bearer ${SECRETS.PLEROMA_ACCESS_TOKEN}`) return reply({ error: 'Invalid credentials.' }, 403)
    if (name === 'instance') return reply(this.instance)
    if (name === 'verify_credentials') return reply({ id: 'me' })
    if (name === 'timeline') {
      const maxId = Number(new URL(url).searchParams.get('max_id') ?? Infinity)
      return reply(this.statuses.filter((status) => Number(status.id) < maxId).reverse().slice(0, 40))
    }
    if (name === 'media') {
      const id = `m${this.media.size + 1}`
      this.media.set(id, body.toString('latin1'))
      return reply({ id, type: 'image', url: `https://pleroma.example/media/${id}` })
    }
    if (name === 'mediaStatus') return reply({ id: url.split('/').at(-1) })
    if (name === 'statuses') return this.withKey(headers.get('Idempotency-Key')!, () => ({ status: 200, body: this.post(json) }))
    return reply({ error: 'Not implemented' }, 404)
  }

  /** 失敗の応答も記憶し、同じキーには同じ応答を返す */
  withKey(key: string, handle: () => { status: number; body: unknown }): Response {
    const cached = this.idempotency.get(key)
    const { status, body } = cached ?? handle()
    this.idempotency.set(key, { status, body })
    return reply(body, status, cached && { 'Idempotent-Replayed': 'true' })
  }

  post({ status, media_ids = [], visibility }: any, createdAt = Date.now()): any {
    const id = String(this.statuses.length + 1)
    const text = status.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    const content = text.replace(/https?:\S+/g, (link: string) => `<a href="${link}">${link}</a>`).replace(/\n/g, '<br/>')
    const posted = {
      id,
      url: `https://pleroma.example/notice/${id}`,
      created_at: new Date(createdAt).toISOString(),
      content,
      visibility,
      media_attachments: media_ids.map((media: string) => ({ id: media })),
    }
    this.statuses.push(posted)
    return posted
  }
}
