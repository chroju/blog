import type { PostType } from '../types.ts'
import { TYPE_LABELS } from './text.ts'

export const SITE_TITLE = 'chroju.dev/pub'
export const DESCRIPTION = 'chroju が読んだもの、見たもの、聴いたもの、書き留めたことの記録'

export function pageTitle(label: string): string {
  return `${label} - ${SITE_TITLE}`
}

export function listTitle(type: PostType | undefined): string {
  return type ? pageTitle(TYPE_LABELS[type]) : SITE_TITLE
}

export function listPath(type: PostType | undefined, before?: string): string {
  const query = [type && `type=${type}`, before && `before=${before}`].filter(Boolean).join('&')
  return query ? `/pub?${query}` : '/pub'
}

export function feedPath(type: PostType | undefined): string {
  return type ? `/pub/feed.xml?type=${type}` : '/pub/feed.xml'
}
