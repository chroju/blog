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

## 9. API はすべてのオリジンに CORS を許可する

ブックマークレットは閲覧中のページから要求を送るため、許可するオリジンを決められません。`/pub/micropub` と `/pub/media` で `Access-Control-Allow-Origin: *` を返します。

認証には Cookie を使わず、要求ごとにトークンを付けます。ほかのサイトが閲覧者の権限を借りて投稿することはできないため、オリジンを限っても安全性は上がりません。

**代償:** ブックマークレットに書いたトークンは、開いたページから読み取れます。`create` だけを許可したトークンを使い、通常はユーザースクリプトを勧めます。

## 10. 公開ページで `unsafe-inline` を許可しない

本文とタイトルは外部から届いた文字列なので、エスケープに漏れがあっても実行されないようにします。`layout()` のインラインスクリプトと Pub のスタイルは、ハッシュで許可します。ハッシュを出力から計算するため、ブログのコードを変更する必要がなく、更新漏れも起こりません。

nonce は応答ごとに値が変わり、ETag で同じ内容かを判定できなくなるため、採用しません。

## 11. 本文はプレーンテキストだけにする

HTML を受け付けると、安全な要素だけを残す処理を持ち続ける必要があります。SNS にはプレーンテキストで送るため、HTML の利点は小さいと判断しました。`content` の `html` は、タグを除去せず 400 にします。黙って除去すると、意図と異なる内容を公開するためです。

URL は表示するときにリンクにします。

## 12. 見た目は罫線で区切った一覧にする

[hacktk.net/checked](https://hacktk.net/checked/) の簡素さを参考に複数の案を作り、所有者が選んで承認しました。

- 日付ごとの見出しの下に、投稿を細い罫線で区切って並べます。
- コメントに背景色を付けません。灰色の背景に載せると、参考にしたページと同じ見た目になるためです。
- コメントは、文字を小さく薄くし、左に縦線を引いて題と見分けます。種別のアイコンは左端に縦にそろえ、題の始まる位置がずれないようにします。
- ブログの更新通知は、所有者の希望で一覧にも載せます。中身は元の記事にあるため、個別ページは作りません。RSS には、ブログの RSS と重複するため載せません。
- SNS へのリンクは、名前ではなくロゴのアイコンにします。読み上げのため、リンクに「Bluesky の投稿」のような名前を付けます。ロゴは [simple-icons](https://github.com/simple-icons/simple-icons)（CC0）のものです。
- 色と書体はブログの変数に従い、ダークモードにも対応します。
- 種別で絞り込むリンクは、所有者の希望でいったん外しました。機能は `?type=` に残しているため、必要になればリンクを戻すだけで済みます。
- ファビコンは、出典（ホスト名か著者）の横に表示します。題の先頭に付けると、題の始まる位置が投稿によってずれるためです。
- ファビコンの画像は、Google の取得サービス（`www.google.com/s2/favicons`）を閲覧者のブラウザから直接読み込みます。取得、形式の変換、保存を Pub に実装せずに済みます。代わりに、一覧にある対象のホスト名が Google に伝わります。`referrerpolicy="no-referrer"` を付け、どのページから読み込んだかは送りません。

## 13. Pub のデプロイは手動で行う

ブログは `main` への push でデプロイしますが、Pub は `workflow_dispatch` だけで動かします。最初のデプロイには D1、R2、Secrets の準備が必要で、本番への公開は所有者が判断するためです。`database_id` が仮の値の間は、ワークフローが途中で止まります。

CI では Pub の検証を別のジョブにします。Pub の失敗とブログの失敗を見分けられます。

## 14. D1 と R2 は Terraform で作る

Worker が使うリソースは Terraform、Worker 自体は Wrangler で管理します。D1 と R2 の変更は適用前に plan で確認でき、`prevent_destroy` で原本の削除も防げます。Worker まで Terraform で管理すると、ビルドと `wrangler.jsonc` の設定が二重になるため、含めません。

state と実行は HCP Terraform に置きます。Cloudflare のトークンを手元や GitHub に置かずに済みます。適用は手動で承認します。Secrets は値が state に残るため、Terraform では扱いません。

## 15. 自分のブログの RSS は Pub が確認する

当初は、GitHub Actions や IFTTT から `/pub/announce` を呼ぶ想定でした。次の理由で、Pub の Cron が自分のブログの RSS を確認する方法にしました。

- 通知専用トークンの発行と登録、外部サービスの設定が要りません。
- GitHub Actions の定期実行は、公開リポジトリでは[60日間活動がないと自動で止まります](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)。
- IFTTT の Webhooks は、無料プランで使えるかを公式の記載から確認できませんでした。

対象は設定に書いた自分のブログだけで、任意の RSS を購読する機能にはしません。通知は通常15分以内、ほかの配信の再試行と重なると30分ほど遅れます。`/pub/announce` は、ほかの手段から通知するために残します。
