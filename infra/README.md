# インフラ

Cloudflare のリソースのうち、Pub が使う D1 と R2 を Terraform で管理します。理由は [docs/pub/decisions.md](../docs/pub/decisions.md#14-d1-と-r2-は-terraform-で作る) にあります。

## 管理の分担

| 対象 | 管理するもの | 場所 |
|---|---|---|
| D1 `chroju-dev-pub`、R2 `chroju-dev-pub-media` | Terraform | `infra/pub.tf` |
| Pub の Worker、binding、route、Cron | Wrangler | `pub/wrangler.jsonc` |
| D1 のスキーマ | Wrangler のマイグレーション | `pub/migrations/` |
| Pub の Secrets | `wrangler secret put` | リポジトリにも Terraform の state にも置かない |
| ブログの Worker と Custom Domain | Wrangler | `wrangler.jsonc` |
| HCP Terraform の workspace と変数、API トークン | 手動（最初の1回） | HCP Terraform、Cloudflare |

## 最初の1回だけ行う作業

`infra/` が `main` にあることが前提です。workspace はマージの後に作り、最初の実行は手動で始めます。

1. **Cloudflare の API トークンを作る。** ブログの Worker と同じアカウントに限定し、次の権限だけを付けます。GitHub Actions のトークンとは分けます。
   - Account / D1 / Edit
   - Account / Workers R2 Storage / Edit
2. **R2 が有効か確かめる。** 使ったことがないアカウントでは、[ダッシュボードで契約の手続き](https://developers.cloudflare.com/r2/get-started/)が必要です。
3. **HCP Terraform に workspace を作る。** Version control workflow を選びます。
   - リポジトリ: `chroju/blog`、名前: `blog`
   - Terraform working directory: `infra`
   - 実行の条件: `infra/**` が変わったときだけ
   - PR での自動の plan（speculative plan）: 有効
   - Apply method: 手動
   - Terraform version: `~>1.17.0`
4. **workspace の変数を設定する。**
   - Terraform 変数 `account_id`: Cloudflare のアカウント ID
   - 環境変数 `CLOUDFLARE_API_TOKEN`: 1 のトークン。**Sensitive** にします
5. **適用する。** workspace で実行を始め、plan が「2 to add」だけであることを確かめて承認します。
6. **ID を反映する。** 出力 `pub_d1_database_id` を `pub/wrangler.jsonc` の `database_id` に設定し、PR を作ります。

続きは [docs/pub/deploy.md](../docs/pub/deploy.md) にあります。

## 変更するとき

- `infra/` を変えて PR を作ります。CI が書式と構文を検査し、HCP Terraform が plan の結果を PR に表示します。
- `main` にマージすると plan が実行されます。HCP Terraform で承認すると適用されます。
- 新しい binding を足すときは、先にリソースを適用し、その後で `pub/wrangler.jsonc` に加えます。
- 手元で plan するには、`terraform login` の後、`TF_CLOUD_ORGANIZATION` と `TF_WORKSPACE` を設定し、`infra/` で `terraform init` と `terraform plan` を実行します。
- D1 と R2 には `prevent_destroy` を付けています。名前の変更など、作り直しになる変更は plan で失敗します。
- Terraform を上げるときは、`versions.tf`、`.github/workflows/ci.yml`、workspace の設定を揃えます。
