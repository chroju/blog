# Pub のデプロイと運用

Pub は、ブログとは別の Worker `chroju-dev-pub` です。設定は `pub/wrangler.jsonc` にあります。コマンドはリポジトリの最上位で実行します。

Cloudflare と SNS の事実は 2026-12-30 時点の公式資料によります。手順1と2は 2026-12-30 に完了しました。Worker のデプロイはまだ行っていません。

## 所有者が行う作業

次の作業には、アカウントの権限、支払い、秘密の値が関わるため、所有者が行います。

| 作業 | 理由 |
|---|---|
| HCP Terraform の workspace と変数の設定、適用の承認 | Cloudflare の API トークンを扱い、D1 と R2 を作る |
| Secrets の登録 | トークンと SNS の認証情報を扱う |
| Bluesky の app password、Pleroma のトークンの発行 | SNS アカウントでの操作 |
| Cloudflare の API トークンの権限の変更、GitHub の Secrets の登録 | デプロイの権限を決める |
| 最初のデプロイの実行、デプロイ後の確認、route の設定 | 本番の公開範囲が変わる |

`pub/wrangler.jsonc` の変更、マイグレーションの追加、ローカルでの検証は、所有者でなくても行えます。

## 初期設定

### 1. D1 と R2 を作る

D1 と R2 は Terraform で作ります。[infra/README.md](../../infra/README.md#最初の1回だけ行う作業) の手順で、HCP Terraform の workspace を用意して適用します。R2 の無料枠を超えた分は課金されます。バケットは非公開のままにします。画像は Worker が配信します。

### 2. D1 の ID を設定する

Terraform の出力 `pub_d1_database_id` を、`pub/wrangler.jsonc` の `database_id` に設定して、`main` にマージします。

### 3. Images

作業はありません。[最初から Free プランで、月5,000件までの変換を無料で使えます](https://developers.cloudflare.com/images/pricing/)。binding は `pub/wrangler.jsonc` で設定済みです。[公式の説明](https://developers.cloudflare.com/images/optimization/binding/)にはアカウントや zone での有効化の手順がありません。不要であることは、デプロイ後に画像を投稿して確かめます。

### 4. マイグレーションを適用する

```sh
npx wrangler login
npx wrangler d1 migrations apply DB --remote -c pub/wrangler.jsonc
```

GitHub Actions からデプロイする場合は、デプロイの前に自動で適用されるため、省略できます。

### 5. `PUB_TOKENS` を登録する

```sh
npm run pub:token add admin all
```

トークンの発行から登録までを行います。詳しくは [usage.md](usage.md#トークン) にあります。Worker がまだないため、空の Worker が作られます。route はデプロイするまで設定されません。

SNS の認証情報は、[最初の確認](#8-デプロイ後の確認)が終わってから登録します。それまでは SNS に投稿できません。

| Secret | 内容 | 必須 |
|---|---|---|
| `PUB_TOKENS` | API のトークン（ハッシュ） | 必須。ないと書き込みがすべて 403 になる |
| `BLUESKY_IDENTIFIER` | ハンドル。例 `example.bsky.social` | Bluesky に配信するとき |
| `BLUESKY_APP_PASSWORD` | app password | Bluesky に配信するとき |
| `BLUESKY_SERVICE` | セッションを作るサービスの URL。省略すると `https://bsky.social` | 任意 |
| `PLEROMA_BASE_URL` | インスタンスの URL。例 `https://pleroma.example` | Pleroma に配信するとき |
| `PLEROMA_ACCESS_TOKEN` | アクセストークン | Pleroma に配信するとき |

### 6. API トークンの権限

GitHub Actions からデプロイする場合に必要です。`deploy-pub.yml` は、ブログのデプロイと同じ Secret `CLOUDFLARE_API_TOKEN` と `CLOUDFLARE_ACCOUNT_ID` を使います。

| 権限 | 範囲 | 用途 |
|---|---|---|
| Workers Scripts: Edit | アカウント | Worker のデプロイ |
| Workers Routes: Edit | zone `chroju.dev` | route の設定 |
| D1: Edit | アカウント | マイグレーション |
| Workers R2 Storage: Edit | アカウント | バケットの binding |

- テンプレート [Edit Cloudflare Workers](https://developers.cloudflare.com/fundamentals/api/reference/template/) には D1 以外の3つが含まれます。[D1 の権限](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)を加えてください。
- アカウントと zone は、使うものだけに絞ります。
- 現在のトークンが持つ権限と、R2 の権限を Read に減らせるかは未確認です。
- ブログ用のトークンに D1 の権限を足したくない場合は、Pub 用のトークンを別の Secret に登録し、`deploy-pub.yml` の `apiToken` を変えます。

### 7. デプロイする

GitHub の Actions で「Deploy Pub」を選び、`main` ブランチで実行します。push では動きません。検証、マイグレーション、デプロイを順に行います。`database_id` が仮の値のときと、`main` 以外のブランチでは、Cloudflare に接続する前に止まります。

手動実行のボタンは、[ワークフローのファイルが既定のブランチにあると表示されます](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch)。

手元から行う場合:

```sh
npm ci
npm run pub:check
npm run pub:test
npx wrangler d1 migrations apply DB --remote -c pub/wrangler.jsonc
npx wrangler deploy -c pub/wrangler.jsonc
```

### 8. デプロイ後の確認

SNS の認証情報を登録する前に、上から順に確認します。

**route。** route は[同じホスト名の Custom Domain より優先されます](https://developers.cloudflare.com/workers/configuration/routing/routes/)。Pub とブログの両方を確かめます。

```sh
for path in /pub '/pub?type=note' /pub/feed.xml / /blog /feed.xml; do
  curl -sS -o /dev/null -w "%{http_code} $path\n" "https://chroju.dev$path"
done
curl -sSI https://chroju.dev/pub | grep -i '^link:.*micropub'
```

すべて 200 で、最後のコマンドが `Link` ヘッダーを表示すれば、Pub とブログが正しく分かれています。

**無料枠を超えたときの動作。** Workers Free では、アカウント全体で[1日10万件のリクエストを超えると](https://developers.cloudflare.com/workers/platform/limits/#daily-requests)、route の設定によって動作が変わります。

- Fail closed: エラー 1027 を返します。
- Fail open: Worker がないものとして扱います。

Fail closed にします。投稿に失敗したことがクライアントに分かり、API への要求がブログ側に流れません。ダッシュボードの Workers & Pages → `chroju-dev-pub` → Settings → Domains & Routes で route を開いて確認します。既定値、設定欄の正確な位置、再デプロイ後も設定が残るかは未確認です。

どちらの設定でも、Pub が無料枠を使い切ると、このアカウントのほかの Worker にも影響します。ブログの静的アセットへのリクエストは[無料・無制限](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/)です。

**HTTPS。** トークンを平文で送らないよう、[SSL/TLS → Edge Certificates の Always Use HTTPS](https://developers.cloudflare.com/ssl/edge-certificates/additional-options/always-use-https/) を有効にします。zone 全体の設定なので、ブログにも適用されます。

```sh
curl -sSI http://chroju.dev/pub | grep -iE '^(HTTP|location)'
```

`https://chroju.dev/pub` への転送が返ることを確認します。転送はトークンを送った後に起こるため、クライアントには必ず `https://` の URL を設定してください。

**認証。** トークンなしと、誤ったトークンが拒否されることを確かめます。

```sh
curl -sS -w ' %{http_code}\n' 'https://chroju.dev/pub/micropub?q=config'
curl -sS -w ' %{http_code}\n' -H 'Authorization: Bearer invalid' 'https://chroju.dev/pub/micropub?q=config'
```

401 と 403 が返ります。

**配信なしの投稿。** 写真を1件投稿し、表示を確かめて削除します。`mp-syndicate-to` は指定しません。非公開の投稿はないため、削除するまで一覧と RSS に載ります。見られてもよい内容にしてください。

```sh
PUB=https://chroju.dev/pub
read -rs PUB_TOKEN
pub() { curl -sS -H "Authorization: Bearer $PUB_TOKEN" "$@"; }

post=$(pub -o /dev/null -w '%header{location}' "$PUB/micropub" -F 'photo=@photo.jpg' --form-string 'content=動作確認')
echo "$post"
pub -i "$PUB/micropub" --data-urlencode 'action=delete' --data-urlencode "url=$post"
curl -sS -o /dev/null -w '%{http_code}\n' "$post"
```

最後に 410 が返ります。添付した画像は残ります（[画像を消す](#画像を消す)）。

**CSP と Google Analytics。** ブラウザで `/pub` を開き、開発者ツールのコンソールに CSP の違反がないこと、テーマの切り替えが動くこと、Google Analytics のリアルタイムレポートに表示が記録されることを確認します。

**CPU 時間。** Workers Free の上限は [1回 10 ms](https://developers.cloudflare.com/workers/platform/limits/#cpu-time) です。写真の投稿、一覧の表示、Cron の CPU 時間を、[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) の呼び出しの記録で確認します。`Exceeded CPU limit` が続くなら、Workers Paid を検討します。

**SNS への配信。** ここまで問題がなければ、[SNS の認証情報](#sns-の認証情報を登録する)を登録し、配信先を1つずつ指定して投稿します。実際の SNS に公開されます。

## SNS の認証情報を登録する

### Bluesky

[app password は、ログイン用のパスワードとは別に発行し、個別に取り消せるパスワードです。アカウントの削除など一部の操作はできません](https://github.com/bluesky-social/atproto-website/blob/main/src/app/%5Blocale%5D/specs/xrpc/en.mdx)。

1. Bluesky の Settings → Privacy and Security → App passwords（[`https://bsky.app/settings/app-passwords`](https://bsky.app/settings/app-passwords)）を開きます。
2. Add App Password を選び、`chroju-dev-pub` のような名前を付けます。
3. 「Allow access to your direct messages」は有効にしません。
4. 表示された値を登録します。

```sh
npx wrangler secret put BLUESKY_IDENTIFIER -c pub/wrangler.jsonc
npx wrangler secret put BLUESKY_APP_PASSWORD -c pub/wrangler.jsonc
```

画面の名前は[公式アプリのソースコード](https://github.com/bluesky-social/social-app/tree/main/src/screens/Settings)で確認しました。

### Pleroma

必要な scope は次の5つです（[Pleroma のソースコード](https://github.com/pleroma-social/pleroma/tree/develop/lib/pleroma/web/mastodon_api/controllers)）。

| scope | 用途 |
|---|---|
| `write:statuses` | 投稿 |
| `write:media` | 画像のアップロード |
| `read:media` | 画像の処理が終わったかの確認 |
| `read:accounts`、`read:statuses` | 結果が不明な配信が、投稿済みかの確認 |

[OAuth のアプリを登録し](https://github.com/pleroma-social/pleroma/blob/develop/docs/configuration/cheatsheet.md#oauth2-pleroma-as-oauth-20-provider-settings)、認可コードをトークンに交換します。

```sh
BASE=https://pleroma.example
SCOPES='read:accounts read:statuses read:media write:statuses write:media'
curl -sS "$BASE/api/v1/apps" \
  --data-urlencode 'client_name=chroju-dev-pub' \
  --data-urlencode 'redirect_uris=urn:ietf:wg:oauth:2.0:oob' \
  --data-urlencode "scopes=$SCOPES"
```

応答の `client_id` を次の URL に入れてブラウザで開き、許可してコードを受け取ります。

```text
https://pleroma.example/oauth/authorize?response_type=code&client_id=<client_id>&redirect_uri=urn:ietf:wg:oauth:2.0:oob&scope=read:accounts%20read:statuses%20read:media%20write:statuses%20write:media
```

```sh
curl -sS "$BASE/oauth/token" \
  --data-urlencode 'grant_type=authorization_code' \
  --data-urlencode 'client_id=<client_id>' \
  --data-urlencode 'client_secret=<client_secret>' \
  --data-urlencode 'redirect_uri=urn:ietf:wg:oauth:2.0:oob' \
  --data-urlencode 'code=<コード>'
```

応答の `access_token` を登録します。

```sh
npx wrangler secret put PLEROMA_BASE_URL -c pub/wrangler.jsonc
npx wrangler secret put PLEROMA_ACCESS_TOKEN -c pub/wrangler.jsonc
```

Pub は Pleroma のトークンを更新しません。[有効期間の既定値は100年](https://github.com/pleroma-social/pleroma/blob/develop/config/config.exs)ですが、応答の `expires_in`（秒）が短いインスタンスでは、期限の前に発行し直してください。この手順はソースコードで確認したもので、実際のインスタンスでは未確認です。

## 通常のデプロイ

1. 変更を `main` に取り込みます。プルリクエストでは CI の `pub` ジョブが検証します。
2. Actions の「Deploy Pub」を `main` で実行します。

マイグレーションは新しいコードより先に適用されます。切り戻しに備え、1つ前のコードでも動く変更（列や表の追加など）にします。列の削除や名前の変更は、使わなくなった後のデプロイに分けます。

## 切り戻しと切り離し

### 前のバージョンに戻す

```sh
npx wrangler versions list -c pub/wrangler.jsonc
npx wrangler rollback <version-id> -c pub/wrangler.jsonc
```

[D1 と R2 の内容は元に戻りません](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/)。ブログには影響しません。

### Pub を止める

ブログに影響が出たときや、不正な投稿が続くときは、route を外します。

1. ダッシュボードの Workers & Pages → `chroju-dev-pub` → Settings → Domains & Routes で、`chroju.dev/pub*` を削除します。
2. `/pub` がブログの 404 になり、ブログのほかのページが表示されることを確認します。

- route を外しても Cron は動き続け、未完了の配信を送ります。配信も止めるには、`npx wrangler secret delete BLUESKY_APP_PASSWORD -c pub/wrangler.jsonc` と `npx wrangler secret delete PLEROMA_ACCESS_TOKEN -c pub/wrangler.jsonc` を実行します。未完了の配信は `failed` になり、登録し直した後に再試行できます。
- 次にデプロイすると、[設定ファイルの route が再び設定されます](https://developers.cloudflare.com/workers/wrangler/configuration/)。直るまで「Deploy Pub」を実行しないでください。
- トークンの漏えいだけが原因なら、route を外さず[トークンを交換](#トークンの交換)します。

## 失敗の監視

- 配信の失敗: `GET /pub/deliveries?status=failed`（scope `read`）。使い方は [usage.md](usage.md#配信の確認と再試行) にあります。
- Worker のエラー: ダッシュボードの `chroju-dev-pub` のログ。手元では `npx wrangler tail chroju-dev-pub --format pretty` で見られます。

エラーは JSON で記録します。

| `event` | 意味 |
|---|---|
| `delivery.attempt_failed` | 配信に失敗した。`status` が `failed` なら自動の再試行は終わっている |
| `delivery.interrupted`、`delivery.success_not_recorded` | 配信の結果を記録できなかった。SNS に投稿されている可能性がある |
| `media.transform` | 画像を変換できなかった |
| `auth.config` | `PUB_TOKENS` が正しい JSON ではない |
| `enrich.failed` | ページのタイトルを取得できなかった。投稿は保存されている |
| `unhandled` | 想定外のエラー |

自動の通知は設定していません。Cloudflare の [Notifications → Monitors で、ログの条件に一致したときの通知](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)を作れます。使えるかどうかはプランと権限によるため、未確認です。ログの保存期間は[最長7日](https://developers.cloudflare.com/workers/observability/logs/workers-logs/#limits)なので、配信の失敗は `/pub/deliveries` で週に1回確認してください。

## バックアップと復元

| 対象 | 方法 |
|---|---|
| D1 の直近の状態 | [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)。常に有効で、Free は7日、Paid は30日前まで戻せる |
| D1 の長期の保存 | `wrangler d1 export` |
| R2 の画像 | rclone でコピー。R2 に Time Travel はない |

自動のバックアップは設定していません。月に1回と、マイグレーションの前に、手動で取得してください。

### 取得

```sh
npx wrangler d1 export DB --remote --output pub-backup.sql -c pub/wrangler.jsonc
```

- **このファイルには Bluesky のセッション（`service_state` 表）が入っています。** リポジトリや公開の場所に置かず、暗号化して保存します。
- 削除済みの投稿の本文も入っています。
- [データベースが大きいと、取得中は D1 がほかの要求に応答しません](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/export/)。

R2 は、ダッシュボードの R2 → Manage R2 API tokens で、このバケットだけを読めるトークンを作り、[rclone を設定します](https://developers.cloudflare.com/r2/examples/rclone/)。

```sh
rclone copy r2:chroju-dev-pub-media ./pub-media-backup
```

### 復元

復元した時点の後に送った配信は、記録が失われます。そのまま動かすと、未完了に戻った配信を SNS に二重に投稿することがあります。Time Travel でもバックアップでも、次の順に進めます。

1. [Pub を止めます](#pub-を止める)。route を外し、SNS の Secret も削除します。
2. データを戻します。

   Time Travel（元のデータベースを上書きします）:

   ```sh
   npx wrangler d1 time-travel restore chroju-dev-pub --timestamp='2026-01-02T15:04:05+09:00'
   ```

   表示される、直前の状態を示す bookmark を控えます。取り消すときに使います。

   バックアップ（新しいデータベースに入れます）:

   ```sh
   npx wrangler d1 create chroju-dev-pub-restored --location apac
   npx wrangler d1 execute chroju-dev-pub-restored --remote --file pub-backup.sql
   ```

   件数を確かめてから、`pub/wrangler.jsonc` の `database_name` と `database_id` を書き換えます。復旧後に、Terraform の管理対象も新しいデータベースに切り替えます。`infra/pub.tf` の名前を書き換えるだけでは作り直しとみなされ、`prevent_destroy` で失敗します。古いデータベースは [`removed` ブロック](https://developer.hashicorp.com/terraform/language/block/removed)（`destroy = false`）で削除せずに管理から外し、新しいデータベースは [`import` ブロック](https://developer.hashicorp.com/terraform/language/block/import)で取り込みます。
3. 未完了の配信を取り消します。`<データベース名>` は、戻したデータベースの名前です。

   ```sh
   npx wrangler d1 execute <データベース名> --remote --command "UPDATE deliveries SET status = 'canceled', next_attempt_at = NULL, lease_until = NULL WHERE status IN ('pending', 'delivering')"
   ```

4. 画像を失った場合は戻します。Pub は `Content-Type` が `image/webp` の画像だけを配信するため、[ヘッダーの指定](https://rclone.org/docs/#header-upload-stringarray)が必要です。

   ```sh
   rclone copy ./pub-media-backup r2:chroju-dev-pub-media --header-upload 'Content-Type: image/webp'
   ```

5. デプロイして route を戻し、表示を確かめてから SNS の Secret を登録し直します。

取り消した配信を送り直すには、SNS にまだ投稿がないことを確かめ、更新で `mp-syndicate-to` を指定します。

D1 の書き出しと取り込みは、ローカルの D1 で確認しました。Time Travel と rclone は未確認です。

### 画像を消す

投稿を削除しても画像は残ります。`<id>` は画像の URL の末尾です。使っている投稿がないことを確かめてから実行します。

```sh
npx wrangler r2 object delete chroju-dev-pub-media/media/<id> --remote
npx wrangler d1 execute DB --remote -c pub/wrangler.jsonc --command "DELETE FROM media WHERE id = '<id>'"
```

一度表示したブラウザには、最長1年間キャッシュが残ります。

## トークンの交換

漏えいが疑われるときは、すぐに `npm run pub:token remove` で該当するトークンを無効にします。

| 対象 | 手順 |
|---|---|
| Pub のトークン | 1. `npm run pub:token add` で別の名前のトークンを発行する。2. クライアントを切り替えた後、`npm run pub:token remove` で古いトークンを無効にする |
| Bluesky | 新しい app password を発行し、`BLUESKY_APP_PASSWORD` を登録し直してから、古いものを削除する |
| Pleroma | 新しいトークンを発行し、`PLEROMA_ACCESS_TOKEN` を登録し直してから、古いものを取り消す |
| Cloudflare の API トークン（GitHub Actions 用） | 新しいトークンを GitHub の Secret に登録してから、古いものを削除する |
| Cloudflare の API トークン（Terraform 用） | 新しいトークンを HCP Terraform の workspace の環境変数 `CLOUDFLARE_API_TOKEN` に登録してから、古いものを削除する |

漏えい後は、`GET /pub/micropub?q=source` と `/pub/deliveries` で、覚えのない投稿と配信がないかを確認します。

Pub は Bluesky のセッションを D1 に保存しています。D1 のバックアップが漏れたときは、app password を削除したうえで、保存したセッションも消します。次の配信でログインし直します。

```sh
npx wrangler d1 execute DB --remote -c pub/wrangler.jsonc --command "DELETE FROM service_state WHERE key = 'bluesky.session'"
```

## 費用と無料枠

個人の利用量なら、無料枠に収まる見込みです。

| サービス | 無料枠 | 超えたとき |
|---|---|---|
| [Workers](https://developers.cloudflare.com/workers/platform/limits/) | 1日10万リクエスト、1回の CPU 時間 10 ms、外部への要求 50件、Cron 5個（アカウント全体） | エラーになる。課金されない |
| [D1](https://developers.cloudflare.com/d1/platform/pricing/) | 1日の読み取り500万行、書き込み10万行、合計 5 GB（[1データベース 500 MB](https://developers.cloudflare.com/d1/platform/limits/)） | エラーになる。課金されない |
| [R2](https://developers.cloudflare.com/r2/pricing/) | 月 10 GB、書き込みなど100万回、読み取りなど1,000万回。転送は無料 | **課金される**。保存は 1 GB あたり月 0.0185 ドル（2026年中に契約した場合、2027-03-15 までは 0.015 ドル） |
| [Images](https://developers.cloudflare.com/images/pricing/) | 月5,000件の変換 | 新しい変換がエラー 9422 になり、画像の投稿が 503 になる。課金されない |
| [Workers Logs](https://developers.cloudflare.com/observability/pricing/) | 1日 0.5 GB、保存7日 | その日の残りは記録されない |

- 画像は1枚の投稿で1件変換します。Bluesky の上限 2 MB を超えた画像は、配信のときにさらに変換します。
- Cron は15分ごとに動き、1日96回のリクエストに相当します。
- Workers Paid にすると、Workers と D1 も超過分が課金されます。[支出の上限](https://developers.cloudflare.com/workers/platform/spend-management/)を設定できます。
