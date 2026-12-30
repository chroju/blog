# Pub（docs/pub/）の保存先。名前は pub/wrangler.jsonc の binding と一致させる

resource "cloudflare_d1_database" "pub" {
  account_id            = var.account_id
  name                  = "chroju-dev-pub"
  primary_location_hint = var.location_hint

  # 新しいデータベースの既定値。省略すると、provider が毎回変更を計画する
  read_replication = {
    mode = "disabled"
  }

  # 投稿の原本があるため、置き換えや削除を防ぐ
  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_r2_bucket" "pub_media" {
  account_id = var.account_id
  name       = "chroju-dev-pub-media"
  location   = var.location_hint

  # 投稿の画像の原本があるため、置き換えや削除を防ぐ
  lifecycle {
    prevent_destroy = true
  }
}
