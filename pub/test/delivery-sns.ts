import { createHash } from 'node:crypto'
import type { OutboundInit, mockNetwork } from './helper.ts'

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

/** lexicon の制約のうち、アダプターが守るべきもの。違反すると本物の PDS は 400 で拒否する */
export function violation(rkey: string, record: any): string | undefined {
  const isUri = (value: unknown) => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9+.-]*:(?:\/\/)?[^\s/][^\s]*$/.test(value)
  if (!/^[234567a-j][234567a-z]{12}$/.test(rkey)) return 'rkey'
  if (record.$type !== 'app.bsky.feed.post' || typeof record.text !== 'string') return 'record'
  if (Number.isNaN(Date.parse(record.createdAt))) return 'createdAt'
  const size = Buffer.byteLength(record.text)
  if (size > 3000 || [...new Intl.Segmenter().segment(record.text)].length > 300) return 'text'
  for (const { index, features } of record.facets ?? []) {
    if (!(index.byteStart >= 0 && index.byteStart < index.byteEnd && index.byteEnd <= size)) return 'facet index'
    if (!features.every((feature: any) => feature.$type === 'app.bsky.richtext.facet#link' && isUri(feature.uri))) return 'facet'
  }
  const { embed } = record
  if (embed?.$type === 'app.bsky.embed.external') {
    const { uri, title, description, thumb } = embed.external
    const validThumb = thumb === undefined || (thumb.$type === 'blob' && thumb.mimeType.startsWith('image/') && thumb.size <= 1_000_000)
    return isUri(uri) && typeof title === 'string' && typeof description === 'string' && validThumb ? undefined : 'external'
  }
  if (embed?.$type === 'app.bsky.embed.images') {
    const valid = ({ image, alt, aspectRatio }: any) =>
      image.$type === 'blob' && image.mimeType.startsWith('image/') && image.size <= 2_000_000 && typeof alt === 'string' && aspectRatio.width >= 1 && aspectRatio.height >= 1
    return embed.images.length <= 4 && embed.images.every(valid) ? undefined : 'images'
  }
  return embed === undefined ? undefined : 'embed'
}

/** Bluesky と Pleroma の、重複防止に関わる動作だけを再現する */
export class FakeSns {
  calls: Call[] = []
  intercept: Intercept = () => undefined
  /** rkey ごとの record */
  records = new Map<string, any>()
  statuses: any[] = []
  /** SNS 以外のページと画像 */
  pages = new Map<string, () => Response>()
  /** pages に要求した URL */
  fetched: string[] = []
  instance: unknown = { max_toot_chars: 5000, max_media_attachments: 4 }
  private access = ''
  private refresh = ''
  private issued = 0
  /** 応答を返し終えていない要求のキーは undefined になる */
  private idempotency = new Map<string, { status: number; body: unknown } | undefined>()
  private media = new Map<string, string | null>()

  constructor(network: ReturnType<typeof mockNetwork>) {
    network.respond((url, init) => this.handle(url, init))
  }

  async handle(url: string, init: OutboundInit): Promise<Response> {
    const { hostname, pathname } = new URL(url)
    if (!['bsky.social', 'pds.example', 'pleroma.example'].includes(hostname)) {
      this.fetched.push(url)
      return this.pages.get(url)?.() ?? new Response('', { status: 404 })
    }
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

  /** Pleroma を再起動する。メモリ上のキーの記憶は失われる */
  restartPleroma(): void {
    this.idempotency.clear()
  }

  /** キーの要求を処理中にする */
  startRequest(key: string): void {
    this.idempotency.set(key, undefined)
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
      const invalid = violation(rkey, record)
      if (invalid) return reply({ error: 'InvalidRequest', message: invalid }, 400)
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
      this.media.set(id, /name="description"\r\n\r\n([^]*?)\r\n--/.exec(body.toString())?.[1] ?? null)
      return reply({ id, type: 'image', url: `https://pleroma.example/media/${id}` })
    }
    if (name === 'mediaStatus') return reply({ id: url.split('/').at(-1) })
    if (name === 'statuses') return this.withKey(headers.get('Idempotency-Key')!, () => ({ status: 200, body: this.post(json) }))
    return reply({ error: 'Not implemented' }, 404)
  }

  /** 失敗の応答も記憶し、同じキーには同じ応答を返す */
  withKey(key: string, handle: () => { status: number; body: unknown }): Response {
    if (this.idempotency.has(key) && !this.idempotency.get(key)) return reply({ error: 'already in progress' }, 409)
    const cached = this.idempotency.get(key)
    const { status, body } = cached ?? handle()
    this.idempotency.set(key, { status, body })
    return reply(body, status, cached && { 'Idempotent-Replayed': 'true' })
  }

  post({ status, media_ids = [], visibility }: any, createdAt = Date.now()): any {
    const id = String(this.statuses.length + 1)
    const text = status.trim()
    const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    const content = escaped.replace(/https?:\S+/g, (link: string) => `<a href="${link}">${link}</a>`).replace(/\n/g, '<br/>')
    const posted = {
      id,
      url: `https://pleroma.example/notice/${id}`,
      created_at: new Date(createdAt).toISOString(),
      content,
      visibility,
      media_attachments: media_ids.map((media: string) => ({ id: media, description: this.media.get(media) ?? '' })),
      // タグを除いて実体参照を戻したもの。<br> は改行にならず消える
      pleroma: { content: { 'text/plain': text.replace(/\n/g, '').replace(/(@\w+)@[\w.]+/g, '$1') } },
    }
    this.statuses.push(posted)
    return posted
  }
}
