terraform {
  required_version = "~> 1.17"

  # state と実行は HCP Terraform が持つ。手元から plan するときの organization と
  # workspace は TF_CLOUD_ORGANIZATION と TF_WORKSPACE で渡す（infra/README.md）
  cloud {}

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.30"
    }
  }
}
