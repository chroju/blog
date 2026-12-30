variable "account_id" {
  description = "Cloudflare のアカウント ID。workspace の変数で設定する"
  type        = string
}

variable "location_hint" {
  description = "D1 と R2 を置く地域"
  type        = string
  default     = "apac"
}
