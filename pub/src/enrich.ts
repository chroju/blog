import { getPost, updatePost } from './db.ts'
import type { Env } from './env.ts'
import { normalizePost, toRawProperties } from './micropub/normalize.ts'
import { fetchPage } from './page.ts'
import { CITE_PROPERTIES, citeOf } from './types.ts'

/** 対象が URL だけの投稿に、ページのタイトルを補う */
export async function enrichPost(env: Env, postId: string): Promise<void> {
  const post = await getPost(env.DB, postId)
  const cite = post && citeOf(post)
  const url = cite?.properties.url?.[0]
  if (!url || cite.properties.name) return
  const title = (await fetchPage(url))?.title
  if (!title) return

  // 取得している間に利用者が更新した場合は、読み直した内容に適用する
  for (let attempt = 0; attempt < 3; attempt++) {
    const latest = await getPost(env.DB, postId)
    const target = latest && citeOf(latest)
    if (!latest || latest.deletedAt !== null || !target || target.properties.url?.[0] !== url || target.properties.name) return
    target.properties.name = [title]
    const derivedName = CITE_PROPERTIES.find((property) => latest.properties[property]?.[0] === target) ?? null
    const next = normalizePost(toRawProperties({ ...latest.properties }), latest.published)
    const { updated } = await updatePost(env.DB, latest, next, { derivedName, now: Date.now() })
    if (updated) return
  }
}
