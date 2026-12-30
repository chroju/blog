# Pub の設計判断

2026-12-30 時点の公式資料に基づく判断です。

## 1. ブログとは別の Worker にする

**判断:** `chroju-dev-pub` を zone route `chroju.dev/pub*` で動かします。同一 Worker は採用しません。

**理由:**

- 同一 Worker では[スクリプトとアセットが1つのバージョンになる](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/)ため、Pub を切り戻すと記事も戻ります。別 Worker ならデプロイも切り戻しも独立します。
- Pub のビルド、マイグレーション、binding の失敗がブログのデプロイを止めません。
- route は[同じホスト名の Custom Domain より優先されます](https://developers.cloudflare.com/workers/configuration/routing/routes/)。緊急時は Pub の route を外すだけで切り離せます。
- 静的アセットへのリクエストは[無料・無制限](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)のままです。

**代償:** 設定とデプロイが2つになります。API トークンに zone の Workers Routes と D1 の権限が必要です。route の照合にはクエリ文字列も含まれるため `/pub*` とし、`/publications` のようなパスは Pub に割り当てられます。

## 2. SNS の API を直接呼ぶ（Buffer を使わない）

- Buffer のヘルプにある接続先は [Mastodon のサーバー](https://support.buffer.com/articles/using-mastodon-with-buffer-owHRCwpxsR)で、Pleroma への対応は確認できませんでした。
- Buffer の投稿作成には、重複防止のためのキーが見つかりませんでした。Bluesky は [`putRecord` の `swapRecord`](https://github.com/bluesky-social/atproto/blob/main/packages/pds/src/api/com/atproto/repo/putRecord.ts)、Pleroma は [`Idempotency-Key`](https://github.com/pleroma-social/pleroma/blob/develop/lib/pleroma/web/plugs/idempotency_plug.ex) で防げます。
- 直接呼べば、投稿 ID と URL が応答ですぐ得られます。料金と外部サービスの枠にも依存しません。

**代償:** セッション更新、リンクの facet、画像サイズの調整を自前で持ちます。Buffer のドキュメントは検索結果の要約での確認にとどまります。アダプターの形にしているため、後から追加できます。

## 3. Bluesky は app password で認証する

個人のサーバー側処理なので、OAuth より単純な app password を使います。OAuth が主流で、app password は[旧来の方式とされています](https://github.com/bluesky-social/atproto-website/blob/main/src/app/%5Blocale%5D/specs/xrpc/en.mdx)が、廃止日は見つかりませんでした。影響はアダプター内に限られます。

## 4. Queues を使わず、D1 + waitUntil + Cron で配信する

配信状態は D1 に必ず持つため、Queues を足すと状態の置き場が2つになります。[`waitUntil`](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil) で即時に送り、失敗と中断は Cron が拾います。個人の投稿量には十分で、[無料枠](https://developers.cloudflare.com/workers/platform/limits/)に収まります。

## 5. 投稿は mf2 の JSON のまま保存する

種別ごとの表や列を作らず、`properties` に Microformats2 の JSON を保存します。種別と日時だけを検索用の列に持ちます。`q=source` と書き出しがそのまま実現でき、語彙の追加にマイグレーションが要りません。

`read-of`、`watch-of`、`listen-of`、`bookmark-of` は [microformats の wiki](http://microformats.org/wiki/h-entry) で proposed とされていますが、独自の語彙を作るより互換性が高いため採用します。

## 6. ID は TID にする

時系列順に並び、13文字と短く、内容や種別に依存しません。編集でも URL が変わりません。

## 7. 画像は保存時に変換する

スマートフォンの写真には位置情報が含まれることがあり、Bluesky には[1枚 2 MB の上限](https://github.com/bluesky-social/atproto/blob/main/packages/api/lexicons/app/bsky/embed/images.json)があります。アップロード時に縮小とメタデータ除去を行い、変換できない画像は保存しません。元画像は残りません。

メタデータの除去は Images に任せず、変換後の WebP から Worker で行います。Images は [WebP の出力にも著作権情報や C2PA を残し](https://developers.cloudflare.com/images/optimization/features/)、binding にはそれを変える設定がありません。画像が変換されずに返ると、位置情報もそのまま残ります。

AVIF は受け付けません。Images の [AVIF の入力は Enterprise プランに限られる](https://developers.cloudflare.com/images/get-started/limits/)ためです。

## 8. 認証情報らしい URL は保存前に拒否する

閲覧中の URL をワンタップで公開する使い方では、署名付き URL などを誤って公開する危険があります。自動で一部を削ると壊れた URL を記録することになるため、400 で拒否します。
