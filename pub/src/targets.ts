import { configuredTargets } from './delivery/index.ts'
import type { Env } from './env.ts'
import { badRequest } from './http.ts'

/** 指定された配信先を検証する。設定されていない配信先を無視すると、配信されないことに気づけない */
export function parseTargets(values: unknown[], env: Env, label: string): string[] {
  const known = new Set(configuredTargets(env).map((target) => target.uid))
  const targets = new Set<string>()
  for (const value of values) {
    if (typeof value === 'string' && value.trim() === '') continue
    if (typeof value !== 'string' || !known.has(value)) throw badRequest(`${label} に未知の配信先が指定されています`)
    targets.add(value)
  }
  return [...targets]
}
