output "pub_d1_database_id" {
  description = "pub/wrangler.jsonc の d1_databases[0].database_id に設定する（秘密ではない）"
  value       = cloudflare_d1_database.pub.uuid
}

output "pub_media_bucket_name" {
  value = cloudflare_r2_bucket.pub_media.name
}
