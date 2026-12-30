# Pub 設計

`https://chroju.dev/pub` で公開する、個人用パブリッシング基盤の設計です。設計判断の理由は [decisions.md](decisions.md) にまとめています。

## 構成

- 独立した Worker `chroju-dev-pub` を、zone route `chroju.dev/pub*` で動かします。ブログの Worker `chroju-dev`（静的アセットのみ）は変更しません。
- コードは同じリポジトリの `pub/` に置きます。レイアウトは `src/templates/html.ts` を共有します。
- D1（`DB`）に投稿、配信状態、配信履歴を、R2（`MEDIA`）に画像を保存します。Images binding（`IMAGES`）で画像の縮小とメタデータ除去を行います。
- Cron Trigger（15分ごと）で未完了の配信を再試行します。Queues は使いません。

```
クライアント ─ Bearer ─▶ Worker ─ 1トランザクション ─▶ D1（posts + deliveries）
                           │ 201 + Location を返す
                           └ waitUntil ─▶ 配信処理 ─▶ Bluesky / Pleroma
Cron（15分ごと）───────────────▶ 配信処理（期限が来た未完了分）
```

## URL

| パス | メソッド | 認証 | 用途 |
|---|---|---|---|
| `/pub` | GET | なし | 一覧。`?type=` で種別の絞り込み、`?before={id}` で過去の投稿 |
| `/pub/{id}` | GET | なし | 個別投稿。削除済みは 410 |
| `/pub/feed.xml` | GET | なし | RSS。`?type=` で絞り込み |
| `/pub/micropub` | GET / POST | 必要 | Micropub Endpoint |
| `/pub/media` | POST | 必要 | Media Endpoint |
| `/pub/media/{id}` | GET | なし | 画像の配信 |
| `/pub/announce` | POST | 必要 | 外部ブログの更新通知 |
| `/pub/deliveries` | GET | 必要 | 配信状態の一覧。`?status=failed` などで絞り込み |
| `/pub/deliveries/{id}/retry` | POST | 必要 | 失敗した配信の再試行 |

`/pub` で始まるほかのパスはすべて Pub の 404 になります。`/publications` のようなパスはブログ側で使えません。末尾スラッシュ付きは、スラッシュなしへ 301 で転送します。

投稿 ID は作成時刻から作る13文字の TID（base32、時系列順に並ぶ）です。作成後は変わりません。予約語（`micropub`、`media`、`announce`、`deliveries`、`feed.xml`）は13文字の TID と衝突しません。

## 認証

Secret `PUB_TOKENS` に `[{"name":"android","sha256":"<hex>","scopes":["create","media"]}]` の形で保存します。トークンの平文は保存しません。比較は SHA-256 ダイジェスト同士を `timingSafeEqual` で行います。

- scope: `create`、`update`、`delete`（undelete を含む）、`media`、`announce`、`read`（`q=source` と配信状態の閲覧）、`deliver`（再試行）。`q=config` と `q=syndicate-to` は有効なトークンであれば scope を問いません。
- トークンは `Authorization` ヘッダーかボディの `access_token` で受け付けます。両方あれば 400。クエリ文字列では受け付けません。
- 認証は `verifyToken(token) → { name, scopes } | null` の1関数に閉じ込め、将来は IndieAuth のトークン検証に差し替えられるようにします。

## Micropub

### 作成

form、multipart、JSON を受け付け、内部では mf2 JSON（`{type, properties}`、値はすべて配列）に正規化します。成功時は 201 と `Location` を返します。`Idempotency-Key` ヘッダー（任意）が同じ作成リクエストには、最初の投稿の URL を返し、新しい投稿を作りません。

種別は次の順で判定します。

| 種別 | 判定に使うプロパティ | 主なプロパティ |
|---|---|---|
| read | `read-of` | `read-status`（`to-read` / `reading` / `finished`） |
| watch | `watch-of` | |
| listen | `listen-of` | |
| bookmark | `bookmark-of` | |
| photo | `photo` | `alt` は `{value, alt}` または `mp-photo-alt` |
| note | 上記なし、`content` が必須 | |

- `*-of` の値は URL 文字列か、`h-cite`（`name`、`url`、`author`）です。URL を持たない書籍などのため、`name` だけの `h-cite` と、URL でない文字列（`name` とみなす）も受け付けます。
- トップレベルの `name` は、対象のタイトルが未指定なら `*-of` の `h-cite` の `name` として扱います（ブックマークレットからの投稿を簡単にするため）。
- 対応プロパティ: `content`（プレーンテキスト。`{html}` はタグを除去せず 400）、`name`、`published`、`category`、`photo`、`*-of`、`read-status`。未知のプロパティは保存せず、無視します。`mp-*` は命令として扱い、保存しません。
- `post-status` が `published` 以外、`visibility` が `public` 以外の場合は、意図しない公開を防ぐため 400 にします。
- `mp-syndicate-to` に未知の配信先があれば 400。指定がなければ配信しません。

### 更新・削除

- JSON の `replace` / `add` / `delete` に対応します。同じプロパティへの操作の重複は 400。更新後も作成時と同じ検証を行い、種別は再判定します。URL は変わりません。
- 更新時に `mp-syndicate-to` を指定すると、まだ配信していない配信先だけに配信を追加します。
- 削除は論理削除で、`undelete` で戻せます。未完了の配信は取り消します。
- **編集・削除は配信済みの SNS 投稿には反映しません。** 再試行時の内容は、最初の配信時に確定した内容です。

### 問い合わせ

`q=config`（`media-endpoint`、`syndicate-to`、`post-types`）、`q=syndicate-to`、`q=source`（`url` 指定と `properties[]`。`url` なしは一覧で、`limit` と `before` に対応）、`q=category`。

### エラー

`{"error": "...", "error_description": "..."}`。400 `invalid_request`、401 `unauthorized`、403 `forbidden`、401 `insufficient_scope`。

## 入力の検証

- URL は `http` / `https` のみ。userinfo を含む URL、IP アドレスやローカルのホスト名、認証情報らしいクエリ（`access_token`、`token`、`api_key`、`password`、`sig`、`signature`、`X-Amz-*` など）を含む URL は 400 にします。`utm_*`、`fbclid`、`gclid` は取り除きます。
- 画像は最大 20 MB。JPEG、PNG、WebP、GIF、AVIF をマジックバイトで判定し、SVG は拒否します。Images で長辺 2048px 以下の WebP に変換し、EXIF（位置情報を含む）を除きます。変換に失敗したら保存しません。
- `photo` には Pub の Media Endpoint の URL か、外部の URL を指定できます。外部の画像は取得せずリンクとして保存し、SNS へは画像として配信しません。
- 外部ページのタイトル取得: `*-of` に URL だけがある場合、保存後に対象ページの `<title>` / `og:title` を取得して `h-cite` の `name` を補います。取得は `redirect: "manual"` で各転送先を再検証し、最大3回、5秒、512 KB に制限します。失敗しても投稿と配信は続けます。

## データモデル

```sql
posts(id PK, type, properties JSON, published TEXT, published_at INTEGER, created_at, updated_at, deleted_at, idempotency_key UNIQUE NULL)
announcements(id PK, url UNIQUE, title, summary, created_at)
deliveries(id PK, source_type 'post'|'announcement', source_id, target, status, payload JSON NULL, remote_key, attempts, next_attempt_at, lease_until, first_attempt_at, uncertain, last_error, remote_id, remote_url, created_at, updated_at, UNIQUE(source_type, source_id, target))
delivery_attempts(id PK, delivery_id, started_at, finished_at, outcome, error)
media(id PK, content_type, size, width, height, created_at)
service_state(key PK, value JSON, updated_at)   -- Bluesky のセッション
```

時刻は UNIX ミリ秒です。`published` は指定された文字列をオフセット付きのまま残します。日付ごとの表示は日本時間を基準にします。並び順は `published_at DESC, id DESC` です。

## 配信

- 状態: `pending` → `delivering` → `succeeded` / `pending`（再試行待ち）/ `failed`。ほかに `canceled`。
- 投稿と配信行は同じ `batch()` で保存します。配信の結果が投稿に影響することはありません。
- 配信処理は、条件付き UPDATE で行を確保（`lease_until` 5分）してから外部へ送ります。リースが切れた行は結果不明（`uncertain`）として再試行します。
- 再試行は 15分、30分、1時間、2時間の間隔で、合計5回まで。`Retry-After` があれば従います。400 などの恒久的なエラーは直ちに `failed` にします。
- 失敗は構造化ログ（`console.error`）と `/pub/deliveries?status=failed` で把握できます。

### アダプター

```ts
interface SyndicationAdapter {
  readonly uid: string    // "bluesky" | "pleroma"
  readonly name: string
  /** 送信内容を確定する。結果は deliveries.payload に保存され、再試行でも同じ内容を使う */
  prepare(item: SyndicationItem, ctx: DeliveryContext): Promise<unknown>
  deliver(payload: unknown, ctx: DeliveryContext): Promise<{ id: string; url: string }>
}
```

エラーは `DeliveryError(kind: 'retryable' | 'permanent', { uncertain, retryAfter })` で表します。認証情報が設定されていない配信先は、`syndicate-to` に出しません。

### 重複防止

- 投稿単位: `Idempotency-Key`。通知単位: 正規化した URL の一意制約。配信単位: `(source, target)` の一意制約とリース。
- Bluesky: rkey（TID）と `createdAt` を最初の試行前に保存し、`putRecord` を `swapRecord: null` で呼びます。`InvalidSwap` なら `getRecord` で既存の投稿を確認して成功とします。
- Pleroma: `Idempotency-Key` を送ります（既定の保持は6時間）。明確に拒否された後は新しいキーを使い、結果不明の後は同じキーを使います。結果不明のまま5時間を超えて再試行するときは、先に自分の最近の投稿を照合します。

### SNS での表示

- note / photo: 本文。上限を超える場合は切り詰めてパーマリンクを付けます。
- bookmark / read / watch / listen: コメント、対象のタイトル、対象の URL。URL がなければパーマリンク。Bluesky ではリンクカードを付けます。
- 更新通知: タイトルと記事 URL。
- Bluesky は300書記素・画像4枚まで、Pleroma はインスタンスの設定値に従います。

## 更新通知（`/pub/announce`）

`{url, title, summary?, targets?}`（JSON / form）。`targets` の既定は変数 `ANNOUNCE_TARGETS`。URL のホストは変数 `ANNOUNCE_HOSTS` に限り、`/pub` 以下の URL は拒否します。新規は 202、既に受け付けた URL は 200 で、どちらも配信状態を返します。Pub の一覧と RSS には載せません。

## 初期実装の対象外

依頼時のスコープ外の項目に加え、SNS への編集・削除の反映、動画と音声のアップロード、Media の削除 API。
