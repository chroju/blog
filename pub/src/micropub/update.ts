import { badRequest, isRecord } from '../http.ts'
import type { PostProperties } from '../types.ts'
import { normalizePublicUrl } from '../url.ts'
import { type RawProperties, toRawProperties } from './normalize.ts'

export interface UpdateOperations {
  replace: RawProperties
  add: RawProperties
  /** 値を指定しなければプロパティごと削除する */
  delete: Map<string, unknown[] | undefined>
  /** 配信を追加する配信先 */
  syndicateTo: unknown[]
}

export function parseUpdate(body: Record<string, unknown>): UpdateOperations {
  const ops: UpdateOperations = {
    replace: operation(body, 'replace'),
    add: operation(body, 'add'),
    delete: parseDelete(body.delete),
    syndicateTo: [],
  }

  const seen = new Set<string>()
  for (const key of [...ops.replace.keys(), ...ops.add.keys(), ...ops.delete.keys()]) {
    if (seen.has(key)) throw badRequest(`${key} に複数の操作が指定されています`)
    seen.add(key)
  }

  // 仕様に定めがないため、クライアントが送り得る位置をすべて受け付ける
  const topLevel = body['mp-syndicate-to']
  ops.syndicateTo = [
    ...(topLevel === undefined ? [] : Array.isArray(topLevel) ? topLevel : [topLevel]),
    ...(ops.replace.get('mp-syndicate-to') ?? []),
    ...(ops.add.get('mp-syndicate-to') ?? []),
  ]
  if (seen.size === 0 && ops.syndicateTo.length === 0) throw badRequest('replace、add、delete のいずれかが必要です')
  return ops
}

function operation(body: Record<string, unknown>, key: 'replace' | 'add'): RawProperties {
  const value = body[key]
  if (value === undefined) return new Map()
  if (!isRecord(value)) throw badRequest(`${key} はオブジェクトで指定してください`)
  return toRawProperties(value)
}

function parseDelete(value: unknown): Map<string, unknown[] | undefined> {
  if (value === undefined) return new Map()
  if (Array.isArray(value)) {
    return new Map(
      value.map((key) => {
        if (typeof key !== 'string') throw badRequest('delete の配列にはプロパティ名を指定してください')
        return [key, undefined]
      })
    )
  }
  if (!isRecord(value)) throw badRequest('delete は配列かオブジェクトで指定してください')
  return toRawProperties(value)
}

/** 保存済みの properties に操作を適用する。結果は normalizePost で検証すること */
export function applyUpdate(current: PostProperties, ops: UpdateOperations): RawProperties {
  const next: RawProperties = new Map(Object.entries(current))
  for (const [key, values] of ops.replace) next.set(key, key === 'photo' ? withAlt(values, ops.replace) : values)
  for (const [key, values] of ops.add) {
    next.set(key, [...(next.get(key) ?? []), ...(key === 'photo' ? withAlt(values, ops.add) : values)])
  }
  for (const [key, values] of ops.delete) {
    if (values === undefined) next.delete(key)
    else next.set(key, (next.get(key) ?? []).filter((stored) => !values.some((value) => isSameValue(stored, value))))
  }
  // 配信先と代替テキストは命令なので、properties としては残さない
  next.delete('mp-syndicate-to')
  next.delete('mp-photo-alt')
  return next
}

/** 代替テキストは同じ操作の中の photo と順番で対応する。追加時に既存の写真とずれないよう先に結合する */
function withAlt(photos: unknown[], source: RawProperties): unknown[] {
  const alts = source.get('mp-photo-alt') ?? []
  return photos.map((photo, i) => (typeof photo === 'string' && alts[i] ? { value: photo, alt: alts[i] } : photo))
}

/** URL を持つ値は、代替テキストやタイトルを除いた URL だけの指定でも一致させる */
function isSameValue(stored: unknown, value: unknown): boolean {
  if (typeof stored === 'string' || typeof value !== 'string') return JSON.stringify(stored) === JSON.stringify(value) || sameUrl(stored, value)
  if (!isRecord(stored)) return false
  if (stored.value === value) return true
  if (!isRecord(stored.properties)) return false
  const { url, name } = stored.properties
  if (Array.isArray(url)) return sameUrl(url[0], value)
  return Array.isArray(name) && name[0] === value
}

/** 保存時に計測用のパラメータを除いているため、送られた値も同じ規則でそろえて比べる */
function sameUrl(stored: unknown, value: unknown): boolean {
  if (typeof stored !== 'string' || typeof value !== 'string') return false
  if (stored === value) return true
  if (!/^https?:/i.test(value)) return false
  try {
    return stored === normalizePublicUrl(value, 'delete')
  } catch {
    return false
  }
}
