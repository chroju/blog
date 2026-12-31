Blog
====

https://chroju.dev

## Tech Stack

フレームワーク非依存の自作静的サイトジェネレーター（Node.js + TypeScript）。

- Node.js 24+（native TypeScript type stripping で `src/*.ts` を直接実行）
- Markdown 処理: unified / remark / rehype
  - シンタックスハイライト: Shiki（ビルド時、ライト/ダーク両テーマ）
  - リンクカード: 自作 remark プラグイン（`src/linkcard.ts`、OGP メタを `.cache/linkcards.json` に永続キャッシュ）
- OGP 画像: satori + resvg-js でビルド時に生成（`dist/og/*.png`）
- RSS: `rss` パッケージで全文入り `feed.xml` を生成
- CSS: 素の CSS + カスタムプロパティ（`styles/site.css`、`prefers-color-scheme` によるダークモード対応）
- ホスティング: Cloudflare Workers (static assets)

## Development

```bash
mise run dev
```

Opens at http://localhost:3000. `posts/`, `src/`, `styles/` の変更を監視して自動で再ビルドする（OGP 画像の生成はスキップされる）。

## Build

```bash
mise run build
```

`dist/` に静的サイト一式（HTML, feed.xml, OGP 画像）を出力する。

- パーマリンクを末尾スラッシュなしで維持するため、ページは `blog/{slug}.html` 形式のフラットなファイルで出力される（Cloudflare の `html_handling: drop-trailing-slash` と対応）
- リンクカードの OGP 情報は `.cache/linkcards.json` にキャッシュされ、新規 URL のみフェッチする。このファイルはコミットする
- OGP 画像は `.cache/og/` にキャッシュされる（gitignore 済み）

```bash
mise run preview  # ビルド済み dist/ を配信のみ（再ビルドなし）
```

## Writing a Post

```bash
mise run new-post <slug>
```

`posts/<slug>.md` を front matter 付きで生成する（`date` は実行時刻で自動入力）。slug はそのまま URL（`/blog/<slug>`）になる。

### Images

```bash
mise run add-image <slug> <name> [src]
```

画像を `public/images/<記事の date>/<name>.<拡張子>` に配置し、埋め込み用の Markdown（`![name](/images/...)`）を標準出力に出してクリップボードにもコピーする。`src` を省略するとクリップボードの画像を PNG で保存する。Vim からは `:r !mise run add-image <slug> <name>` でカーソル位置に挿入できる。

### Front matter

```yaml
---
title: "Post title"
date: "2006-01-02T15:04:05+09:00"
tags: []
---
```

`draft: true` を付けるとビルド対象から完全に除外される（ページ・Markdown ソース・OGP 画像とも生成されない）。

### Lint

textlint is configured for Japanese writing style rules (`.textlintrc`).

```bash
npx textlint posts/<file>.md
```

## Deploy

main ブランチへの push で GitHub Actions が `npm run build` → `wrangler deploy` を実行し、Cloudflare Workers (static assets) へデプロイする。

## Pub

`https://chroju.dev/pub` で公開する、読んだ記事や短文などの記録。[Micropub](https://www.w3.org/TR/micropub/) で投稿し、Bluesky と Pleroma へ配信できる。ブログとは別の Worker（`pub/`）で動き、D1 と R2 を使う。

- [使い方](docs/pub/usage.md)（curl、ユーザースクリプト、Android、更新通知）
- [デプロイと運用](docs/pub/deploy.md)、[Terraform](infra/README.md)（D1 と R2）
- [設計](docs/pub/design.md)、[設計判断](docs/pub/decisions.md)、[Micropub の対応状況](docs/pub/micropub-conformance.md)

```bash
npm run pub:dev    # ローカルで起動（D1、R2、Images もローカルで動く）
npm run pub:token  # トークンの発行と登録（docs/pub/usage.md）
npm run pub:pleroma <URL>  # Pleroma のトークンの取得と登録（docs/pub/deploy.md）
npm run pub:check  # 型検査
npm run pub:test   # テスト（外部の SNS には接続しない）
```

デプロイは GitHub Actions の「Deploy Pub」を手動で実行する。`main` への push では行わない。

## Dependency Updates

Renovate runs every Friday and auto-merges minor/patch updates and devDependency updates.
