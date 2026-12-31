# Pub 設計

`https://chroju.dev/pub` で公開する、個人用パブリッシング基盤の設計です。設計判断の理由は [decisions.md](decisions.md)、使い方は [usage.md](usage.md)、デプロイと運用は [deploy.md](deploy.md)、Micropub の仕様との差異は [micropub-conformance.md](micropub-conformance.md) にまとめています。

## 構成

- 独立した Worker `chroju-dev-pub` を、zone route `chroju.dev/pub*` で動かします。ブログの Worker `chroju-dev`（静的アセットのみ）は変更しません。
- コードは同じリポジトリの `pub/` に置きます。レイアウトは `src/templates/html.ts` を共有します。
- D1（`DB`）に投稿、配信状態、配信履歴を、R2（`MEDIA`）に画像を保存します。Images binding（`IMAGES`）で画像の縮小とメタデータ除去を行います。
- Cron Trigger（15分ごと）で、ブログの新しい記事を確認し、未完了の配信を再試行します。Queues は使いません。

```
クライアント ─ Bearer ─▶ Worker ─ 1トランザクション ─▶ D1（posts + deliveries）
                           │ 201 + Location を返す
                           └ waitUntil ─▶ 配信処理 ─▶ Bluesky / Pleroma
Cron（15分ごと）─┬─────────────▶ 配信処理（期限が来た未完了分）
                 └ ブログの RSS を確認 ─▶ 更新通知を登録 ─▶ 配信処理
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

- scope: `create`、`update`、`delete`（undelete を含む）、`media`、`announce`、`read`（`q=source` と配信状態の閲覧）、`deliver`（再試行）。`q=config`、`q=syndicate-to`、`q=category` は有効なトークンであれば scope を問いません。
- トークンは `Authorization` ヘッダーかボディの `access_token` で受け付けます。両方あれば 400。クエリ文字列では受け付けません。
- 認証は `verifyToken(token) → { name, scopes } | null` の1関数に閉じ込め、将来は IndieAuth のトークン検証に差し替えられるようにします。

### ほかのサイトからの利用（CORS）

ブックマークレットなどブラウザ上のクライアントのため、`/pub/micropub` と `/pub/media` に限り、すべてのオリジンからの要求を許可します。Cookie を使わずトークンで認証するため、credentials は許可しません。

- `OPTIONS` に 204 を返し、`Authorization`、`Content-Type`、`Idempotency-Key` ヘッダーを許可します。
- `Access-Control-Allow-Origin: *` をエラーを含むすべての応答に付け、`Location` をスクリプトから読めるようにします。
- `/pub/announce` と `/pub/deliveries` はブラウザから呼ばないため、対象にしません。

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
- `*-of` の文字列に http(s) の URL が1つだけあり、ほかの文字もあれば、URL を対象に、残りをタイトルにします（Android のアプリは「題 URL」を1つの文字列で共有することが多いため）。URL がないか複数あれば、分けません。トップレベルの `name` があれば、そちらをタイトルにします。
- `Data: A Love Story` のように、スキームに似た語とコロンの後に空白がある文字列は、URL ではなくタイトルとみなします。
- トップレベルの `name` は、対象のタイトルが未指定なら `*-of` の `h-cite` の `name` として扱います（ブックマークレットからの投稿を簡単にするため）。
- フォームの `content[value]` のような項目は、JSON の `{"value": ...}` と同じ値として扱います。
- 対応プロパティ: `content`（プレーンテキスト。`{html}` とフォームの `content[html]` は、タグを除去せず 400）、`name`、`published`、`category`、`photo`、`*-of`、`read-status`。未知のプロパティは保存せず、無視します。`mp-*` は命令として扱い、保存しません。JSON では `properties` の外に置いた `mp-*` も受け付けます。`type` を省くと `h-entry` とみなし、ほかの型は 400 にします。
- `published` は日付と時刻が必要です。オフセットがなければ日本時間とみなし、`+09:00` を付けて保存します。省略時は現在時刻です。未来の日時も受け付け、すぐに公開します（予約投稿は対象外）。
- `post-status` が `published` 以外、`visibility` が `public` 以外の場合は、意図しない公開を防ぐため 400 にします。
- `mp-syndicate-to` に未知の配信先があれば 400。指定がなければ配信しません。

### 更新・削除

- JSON の `replace` / `add` / `delete` に対応します。同じプロパティへの操作の重複は 400。更新後も作成時と同じ検証を行い、種別は再判定します。URL は変わりません。削除済みの投稿の更新は 400。
- 自動取得したタイトルと、トップレベルの `name` や共有された文字列から付いたタイトルは、後から指定された `name` で置き換えます。`h-cite` の中で指定されたタイトルは独立したものとして置き換えないので、変更するには `h-cite` ごと置き換えます。
- 更新時に `mp-syndicate-to` を指定すると、まだ配信していない配信先だけに配信を追加します。
- 削除は論理削除で、`undelete` で戻せます。未完了の配信は取り消します。送信中の配信は、SNS での ID を記録できるよう、結果が出るまで残します。
- `undelete` は取り消した配信を再開しません。再開するには、更新で `mp-syndicate-to` を指定し直します。
- **編集・削除は配信済みの SNS 投稿には反映しません。** 再試行時の内容は、最初の配信時に確定した内容です。

### 問い合わせ

`q=config`（`media-endpoint`、`syndicate-to`、`post-types`）、`q=syndicate-to`、`q=source`（`url` 指定と `properties[]`。`url` なしは一覧で、`limit`（既定20、最大100）と `before` に対応）、`q=category`。削除済みの投稿の `q=source` は 400。

### エラー

`{"error": "...", "error_description": "..."}`。Micropub 以外の API も同じ形で返します。

| 状態 | `error` | 場合 |
|---|---|---|
| 400 | `invalid_request` | 入力の誤り。存在しない投稿の更新・削除を含む |
| 401 | `unauthorized` | トークンがない |
| 401 | `insufficient_scope` | トークンの scope が足りない |
| 403 | `forbidden` | トークンが無効 |
| 404 | `not_found` | パス、画像、配信が存在しない |
| 405 | `method_not_allowed` | 対応しないメソッド |
| 409 | `conflict` | ほかの更新との競合、再試行できない配信 |
| 413 | `invalid_request` | リクエストか画像が大きすぎる |
| 500 | `server_error` | 内部エラー |
| 503 | `temporarily_unavailable` | 配信先が未設定の更新通知、画像変換の月間上限 |

## 入力の検証

- URL は `http` / `https` のみ。userinfo を含む URL、IP アドレスやローカルのホスト名、認証情報らしいクエリ（`access_token`、`token`、`api_key`、`private_key`、`password`、`passphrase`、`authorization`、`sig`、`signature`、`X-Amz-*`、`AIza` で始まる API キーなど）を含む URL は 400 にします。`utm_*`、`fbclid`、`gclid` は取り除きます。
- 名前だけで決められないものは、値も見ます。`session` と、`state` を伴う `code` は、値が ASCII 16文字以上なら秘密とみなします。迷う値は拒否します。ページ送りの `page_token`、`next_token`、`nextPageToken`、`ptoken` と、`mailto:` の値は受け付けます。
- 認証情報の検査は、パスの `;jsessionid=`、フラグメント、クエリの値に入った URL（1段だけ復号）にも行います。`content` や更新通知の `summary` の中の http(s) の URL と、タイトルや `category` などの1行の値も対象で、1行の値ではスキームのない URL も調べます。検査の前に、制御文字と表示されない文字を除きます。エラーには項目名だけを示し、値は出しません。
- 画像は最大 20 MB。JPEG、PNG、WebP、GIF をマジックバイトで判定し、ほかの形式（SVG、AVIF、HEIC など）は 400 にします。Images で長辺 2048px 以下の WebP に変換し、描画に不要なチャンク（EXIF、XMP、C2PA など）を Worker で除きます。変換に失敗したら保存しません。
- 上限: `content` 50,000文字、タイトルなど1行の値 1,000文字、URL 2,048文字（保存する形で）、`photo` 20件、`category` 100件、`Idempotency-Key` 255文字、`summary` 5,000文字。リクエスト全体は、form と JSON が 1 MB、multipart が 40 MB。
- `photo` には Pub の Media Endpoint の URL か、外部の URL を指定できます。外部の画像は取得せずリンクとして保存し、SNS へは画像として配信しません。
- 外部ページのタイトル取得: `*-of` に URL だけがある場合、保存後に対象ページの `<title>` / `og:title` を取得して `h-cite` の `name` を補います。取得は `redirect: "manual"` で各転送先を再検証し、最大3回、5秒、512 KB に制限します。失敗しても投稿と配信は続けます。

## データモデル

```sql
posts(id PK, type, properties JSON, published TEXT, published_at INTEGER, created_at, updated_at, deleted_at, idempotency_key UNIQUE NULL, revision, derived_name NULL)
announcements(id PK, url UNIQUE, title, summary, created_at)
deliveries(id PK, source_type 'post'|'announcement', source_id, target, status, payload JSON NULL, remote_key, attempts, next_attempt_at, lease_until, first_attempt_at, uncertain, last_error, remote_id, remote_url, created_at, updated_at, UNIQUE(source_type, source_id, target))
delivery_attempts(id PK, delivery_id, started_at, finished_at, outcome, error)
media(id PK, content_type, size, width, height, created_at)
service_state(key PK, value JSON, updated_at)   -- Bluesky のセッション、RSS の確認の記録
```

時刻は UNIX ミリ秒です。`published` は指定された文字列をオフセット付きのまま残します。日付ごとの表示は日本時間を基準にします。並び順は `published_at DESC, id DESC` です。

- `revision` は変更のたびに変わる一意な値です。同時に行われた変更の一方だけを成功させます。
- `derived_name` は、`h-cite` の中で指定されていないタイトル（自動取得したものと、トップレベルの `name` や共有された文字列から付いたもの）を持つプロパティ（`bookmark-of` など）です。API では返しません。
- ID が既存の行や画像と衝突したら、既存のものには触れず、別の ID で保存し直します。
- 投稿の保存に失敗したら、投稿がないことを確かめてから、一緒に送られた画像を消します。確かめられなければ残します。

## 配信

- 状態: `pending` → `delivering` → `succeeded` / `pending`（再試行待ち）/ `failed`。ほかに `canceled`。
- 投稿と配信行は同じ `batch()` で保存します。配信の結果が投稿に影響することはありません。
- 配信処理は、条件付き UPDATE で行を確保（`lease_until` 5分）してから外部へ送ります。リースが切れた行は結果不明（`uncertain`）として再試行します。
- 再試行は 15分、30分、1時間、2時間の間隔で、合計5回まで。Cron の実行時刻のずれで1周期遅れないよう、予定は1分早めます。`Retry-After` があれば従います（最長24時間）。400 などの恒久的なエラーは直ちに `failed` にします。
- 1回の実行で処理するのは3件まで。無料枠の外部への要求（50件）に収めるためで、残りは次の Cron が処理します。滞っている配信先に占められないよう、配信先の間で均等に分け、それぞれ期限の古い順に選びます。
- 最初の試行は、タイトルを補った後に `waitUntil` が行います。Cron は、受け付けてから1分以内のまだ試していない行には触れません。
- 投稿が削除されていないことを、行を確保するときと、SNS に投稿を作る直前に確かめます。削除されていれば送らずに `canceled` にします。
- 失敗は構造化ログ（`console.error`）と `/pub/deliveries?status=failed` で把握できます。`/pub/deliveries` は、元の投稿や記事の URL と題も返します。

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

エラーは `DeliveryError(kind: 'retryable' | 'permanent', { uncertain, retryAfter, rotateKey, resolved })` で表します。`rotateKey` は次に新しいキーで送ること、`resolved` は以前の結果不明の試行も届いていないと確認できたことを示します。アダプターは、SNS に投稿を作る直前に `ctx.confirm()` を呼び、投稿が削除されていないことを確かめます。認証情報が設定されていない配信先は、`syndicate-to` に出しません。

### 重複防止

- 投稿単位: `Idempotency-Key`。通知単位: 正規化した URL の一意制約。配信単位: `(source, target)` の一意制約とリース。
- Bluesky: rkey（TID）と `createdAt` を最初の試行前に保存し、`putRecord` を `swapRecord: null` で呼びます。`InvalidSwap` なら `getRecord` で既存の投稿を確認して成功とします。
- Pleroma: `Idempotency-Key` を送ります（既定の保持は6時間）。明確に拒否された後は新しいキーを使い、結果不明の後は同じキーを使います。キーの記憶は Pleroma のメモリ上にあり、再起動で失われます。そのため、結果不明の後は必ず、送る前に自分の最近の投稿を照合します。
  - 最初の試行以降に作られ、本文、画像の枚数、代替テキストが一致し、ほかの配信のものとして記録されていない投稿を、この配信の投稿とみなします。
  - 候補が複数ある、同じ内容で結果不明の配信がほかにある、本文も代替テキストもなく見分けられない、最初の試行の時刻までさかのぼれない、のいずれかなら、重複も取り違えも防ぐため `failed` にします。再試行しても同じ結果になるため、SNS 側を見て判断します。
  - トークンに必要な scope は、投稿の `write:statuses` と `write:media`、画像の処理の確認に使う `read:media`、照合に使う `read:accounts` と `read:statuses` です。

### SNS での表示

- note / photo: 本文。上限を超える場合は切り詰めてパーマリンクを付けます。
- bookmark / read / watch / listen: コメント、空行、対象のタイトル、対象の URL の順です。タイトルと URL は同じ行に並べます。URL がなければパーマリンクを使います。Bluesky ではリンクカードを付けます。
- Bluesky のリンクカード: 対象の URL か更新通知の URL、なければ本文の最初の URL に付けます。画像がある場合は、カードの代わりに画像を付けます。タイトルは投稿や通知のもの、なければリンク先のもの、それもなければ URL です。最初の試行の前にリンク先を取得し、`og:description`（なければ `description`）を説明文、`og:image` をサムネイルにします。更新通知では、指定された `summary` を説明文に使います。画像は 10 MB までの JPEG、PNG、WebP、GIF を、長辺 1200px 以下の WebP に変換します。取得の制限は外部ページのタイトルと同じです。取得や変換に失敗したら、その項目を省いて投稿します。ページの取得は最初の試行だけで行い、画像の取得から送信までは8秒で打ち切ります。
- 画像は4枚まで。上限を超えた画像や外部の画像を載せられないときは、パーマリンクを付けます。Bluesky の画像は、未参照のままだと消えるため、試行のたびにアップロードし直します。
- 更新通知: 「書きました」、空行、タイトル、記事の URL の順です。タイトルと URL は同じ行に並べます。
- URL の表示は、Bluesky では公式アプリと同じく `chroju.dev/blog/ai_codi...` のように縮めます。リンク先は元の URL です。リンクを別に指定できない Pleroma では、そのまま載せます。
- 文字数は、Bluesky が300書記素まで、Pleroma はインスタンスの設定値に従います。画像の枚数も、Pleroma の設定値が4枚より少なければそれに従います。

## 更新通知（`/pub/announce`）

`{url, title, summary?, targets?}`（JSON / form）。`targets` の既定は変数 `ANNOUNCE_TARGETS`。URL のホストは変数 `ANNOUNCE_HOSTS` に限り、`/pub` 以下の URL は拒否します。新規は 202、既に受け付けた URL は 200 で、どちらも配信状態を返します。配信先が1つも設定されていなければ、何も保存せず 503 を返します（受け付けると、同じ URL を後から通知できないため）。Pub の一覧には載せ、RSS には載せません。

URL は https にそろえ、フラグメント、末尾スラッシュ、連続するスラッシュ、計測用のパラメータを除き、パスのパーセントエンコーディングの表記を統一してから比べます。`.html` の有無など、サーバー次第の違いは同じとみなしません。

### ブログの RSS の確認

Cron のたびに、変数 `ANNOUNCE_FEEDS` の RSS 2.0 を取得し、新しい記事を更新通知として登録します。見つけた記事は同じ回に SNS へ送ります。再試行などほかの配信をした回は、次の回に送ります。

- 先頭の 256 KB から、最大20件を読みます。全文を載せた RSS は大きく、CPU 時間の上限があるためです。`ETag` があれば、変わっていない RSS は 304 で済ませます。
- 確認済みの URL（200件まで）と、確認した範囲で最も古い日時を `service_state` に保存します。URL が未確認で、日時がその範囲より新しい記事だけを通知します。記事の削除で範囲に入ってきた過去の記事は通知しません。
- 最初の確認と、7日より長く確認していなかった後の確認では、記録だけを行います。
- 一度に4件以上見つかったら、通知せずに確認済みとし、`feed.too_many_items` をログに残します。
- 取得や解析に失敗したら、記録を変えずに `feed.failed` をログに残し、次の回に確認し直します。
- 外部への要求は1回の実行につき RSS ごとに1件です。転送はたどりません。

## 公開ページ

`/pub`、`/pub/{id}`、`/pub/feed.xml` と、`/pub*` のほかのパスの 404 を返します。閲覧専用で、投稿や編集の画面はありません。ブログの `layout()` と `/css/site.css` を使い、Pub だけのスタイルはページに埋め込みます。

### 一覧と個別ページ

- 一覧は1ページ50件です。日本時間の日付ごとにまとめ、新しい順に並べます。続きは `?before={id}` で表示します。
- 本文は、一覧で1,000文字、RSS で2,000文字まで表示し、超えたら個別ページへの「続きを読む」リンクを付けます。文字と URL の途中では切りません。無料枠の CPU 時間（1回 10 ミリ秒）に収めるためで、D1 からも必要な分だけを読み込みます。個別ページと `q=source` は全文を返します。
- `?type=` の値が種別でない場合と、`before` の投稿がない場合は 404 を返します。`before` には、削除済みの投稿と更新通知も使えます。
- 1件ごとに、対象のタイトルとリンク、画像、コメント、「読んだ · 著者」のような動詞と出典、配信済みの SNS へのリンク、時刻を表示します。時刻が個別ページへのリンクです。出典は著者で、なければホスト名です。対象に URL があれば、出典の前にそのサイトのファビコンを付けます。
- 左端に、種別を表すアイコンを付けます。ブログの更新通知と、変数 `ANNOUNCE_HOSTS` のブログの記事をブックマークした投稿には、吹き出しのアイコンを付けます（`chroju.dev` では `/blog/` 以下だけです）。対象のある投稿の本文はコメントとして、左に縦線を引き、小さく薄い文字で表示します。メモと写真の本文は通常の大きさです。
- ブログの更新通知も、登録した時刻の位置に並べます。題から記事へ直接リンクし、個別ページはありません。`?type=` で絞った一覧には載せません。
- 種別で絞り込むリンクは画面に出しません。`?type=` の URL と、種別ごとの RSS は使えます。
- 個別ページでは、日付、対象の URL、`category` も表示します。画像があれば、最初の Pub の画像を `og:image` に使います。
- SNS へのリンクは、配信に成功したものだけを、SNS のロゴのアイコンで表示します。
- 本文の URL はリンクにします。HTML はエスケープします。
- 削除済みの投稿は 410、存在しない投稿は 404 の HTML を返します。

### RSS

RSS 2.0 で、最新の50件を返します。`?type=` で種別を絞れます。`title` は対象のタイトル、なければ本文の先頭40文字です。`description` に、本文、対象へのリンク、画像を HTML で入れます。`guid` と `link` は個別ページの URL、`category` は投稿の分類です。更新通知は含みません。

### microformats2

一覧は `h-feed`、投稿は `h-entry` です。`p-name`、`e-content`、`u-url`、`dt-published`、`u-photo`、`u-syndication`、`p-author h-card` と、対象を表す `u-read-of`、`u-watch-of`、`u-listen-of`、`u-bookmark-of`（いずれも `h-cite`）を付けます。`p-category` は個別ページだけに付けます。著者の情報は画面には表示しません。

一覧は `<link rel="micropub">` と `Link` ヘッダーで、Micropub Endpoint の場所を示します。

### キャッシュ

HTML と RSS は `Cache-Control: public, max-age=60` です。編集や削除は、遅くとも約1分で再読み込みに反映されます。200 の応答には内容から求めた弱い ETag を付け、変わっていなければ 304 を返します。画像は内容が変わらないため、1年間の `immutable` です。API の応答は `no-store` です。

### Content Security Policy

`default-src 'none'` を基準に、必要なものだけを許可します。

| ディレクティブ | 許可するもの |
|---|---|
| `script-src` | 同じオリジン、Google Tag Manager、`layout()` のインラインスクリプト（SHA-256 ハッシュ） |
| `style-src` | 同じオリジン、Pub のスタイル（SHA-256 ハッシュ） |
| `img-src` | 同じオリジン、`http:` と `https:` の画像（外部の画像を載せられるため） |
| `connect-src` | 同じオリジン、Google Analytics の送信先 |
| `base-uri`、`form-action`、`frame-ancestors` | なし |

インラインスクリプトのハッシュは `layout()` の実際の出力から求めます。ブログ側でスクリプトを変えても、Pub の再デプロイだけで追従します。`Referrer-Policy: strict-origin-when-cross-origin` と `X-Content-Type-Options: nosniff` も付けます。画像は `default-src 'none'; sandbox` で配信します。

## 初期実装の対象外

依頼時のスコープ外の項目に加え、SNS への編集・削除の反映、動画と音声のアップロード、Media の削除 API。
