# Pub の使い方

Pub への投稿、更新、配信の操作はすべて API で行います。API の仕様は [design.md](design.md)、Micropub の対応状況は [micropub-conformance.md](micropub-conformance.md)、初期設定は [deploy.md](deploy.md) にあります。

投稿はすべて公開されます。下書きと非公開の投稿はありません。

- [トークン](#トークン)
- [curl](#curl)
- [ユーザースクリプト](#ユーザースクリプト)（PC のブラウザではこれを推奨します）
- [ブックマークレット](#ブックマークレット)
- [Android（HTTP Shortcuts）](#androidhttp-shortcuts)
- [ブログの更新通知](#ブログの更新通知)
- [エラーが返ったとき](#エラーが返ったとき)
- [ローカルで試す](#ローカルで試す)

## トークン

### 発行

クライアントごとに1つ発行し、必要な scope だけを付けます。1つ漏れても、ほかのクライアントに影響せず無効にできます。

```sh
openssl rand -hex 32
```

表示された値がトークンです。クライアントに設定し、控えはパスワードマネージャーに保存します。Pub に登録するのは、トークンの SHA-256 ハッシュです。次のコマンドは、入力したトークンを画面にもシェルの履歴にも残しません（bash と zsh で使えます）。

```sh
read -rs PUB_TOKEN
printf '%s' "$PUB_TOKEN" | openssl dgst -sha256 -r | cut -d ' ' -f 1
```

`echo` は末尾に改行を加え、ハッシュが変わるため使いません。

### 登録

Secret `PUB_TOKENS` に、すべてのトークンを1つの JSON 配列で登録します。

```json
[
  {"name": "browser", "sha256": "<トークンのハッシュ>", "scopes": ["create"]},
  {"name": "android", "sha256": "<トークンのハッシュ>", "scopes": ["create"]},
  {"name": "blog-ci", "sha256": "<トークンのハッシュ>", "scopes": ["announce"]},
  {"name": "admin", "sha256": "<トークンのハッシュ>", "scopes": ["create", "update", "delete", "media", "read", "deliver", "announce"]}
]
```

```sh
npx wrangler secret put PUB_TOKENS -c pub/wrangler.jsonc
```

- 入力を求められたら、JSON を改行のない1行にして貼り付けます。
- 登録した値は[後から読み出せません](https://developers.cloudflare.com/workers/configuration/secrets/)。追加や削除のたびに全体を登録し直すので、JSON もパスワードマネージャーに保存します。
- `wrangler secret put` は[新しいバージョンを作り、すぐにデプロイします](https://developers.cloudflare.com/workers/configuration/secrets/#via-wrangler)。
- 値の上限は [5 KB](https://developers.cloudflare.com/workers/platform/limits/#account-plan-limits) です。上の形なら30件ほど入ります。

### scope

| scope | できること |
|---|---|
| `create` | 投稿の作成。画像を添付した投稿と、SNS への配信の指定を含みます |
| `update` | 投稿の更新 |
| `delete` | 投稿の削除と復元 |
| `media` | Media Endpoint への画像のアップロード |
| `read` | `q=source` による投稿の取得、配信状態の一覧 |
| `deliver` | 失敗した配信の再試行 |
| `announce` | ブログの更新通知 |

`q=config`、`q=syndicate-to`、`q=category` は、有効なトークンであれば scope がなくても使えます。

無効にする手順は [deploy.md のトークンの交換](deploy.md#トークンの交換)にあります。

## curl

以下の例は、次の準備をしたシェルで実行します。`-w '%header{location}'` には curl 7.84 以降が必要です。

```sh
PUB=https://chroju.dev/pub
read -rs PUB_TOKEN
pub() { curl -sS -H "Authorization: Bearer $PUB_TOKEN" "$@"; }
```

作成に成功すると 201 が返り、`Location` ヘッダーに投稿の URL が入ります。本文は空です。`-i` を付けるとヘッダーを表示します。

### 種別ごとの投稿

メモ（note）:

```sh
pub -i "$PUB/micropub" --data-urlencode 'content=今日は涼しい'
```

ブックマーク（bookmark）。`name` を省くと、Pub がページのタイトルを取得して補います:

```sh
pub -i "$PUB/micropub" \
  --data-urlencode 'bookmark-of=https://example.com/article' \
  --data-urlencode 'name=記事のタイトル' \
  --data-urlencode 'content=コメント（省略可）'
```

読む（read）。`read-status` は `to-read`（読みたい）、`reading`（読書中）、`finished`（読んだ）で、省略もできます:

```sh
pub -i "$PUB/micropub" \
  --data-urlencode 'read-of=https://example.com/article' \
  --data-urlencode 'read-status=finished'
```

URL のない書籍は、`read-of` に書名を指定します。著者も記録するときは JSON を使います:

```sh
pub -i "$PUB/micropub" --json '{
  "type": ["h-entry"],
  "properties": {
    "read-of": [{"type": ["h-cite"], "properties": {"name": ["書名"], "author": ["著者名"]}}],
    "read-status": ["reading"]
  }
}'
```

見る（watch）:

```sh
pub -i "$PUB/micropub" \
  --data-urlencode 'watch-of=https://example.com/video' \
  --data-urlencode 'name=動画のタイトル'
```

聴く（listen）:

```sh
pub -i "$PUB/micropub" \
  --data-urlencode 'listen-of=https://example.com/podcast/1' \
  --data-urlencode 'name=エピソードのタイトル'
```

写真（photo）。`photo` は複数指定でき、`mp-photo-alt` は同じ順番で対応します。必要な scope は `create` だけです:

```sh
pub -i "$PUB/micropub" \
  -F 'photo=@photo.jpg' \
  --form-string 'mp-photo-alt=画像の説明' \
  --form-string 'content=コメント（省略可）'
```

画像は JPEG、PNG、WebP、GIF で、1枚 20 MB、リクエスト全体で 40 MB までです。HEIC は受け付けません。

共通で使える項目:

- `category[]`: 分類。複数指定できます。認証情報を含む URL は指定できません。
- `published`: 日時。`2026-01-02T15:04:05+09:00` の形で指定します。省略すると現在時刻です。未来の日時でもすぐに公開されます。

### 画像を先にアップロードする

Media Endpoint に送り、返った URL を JSON の投稿で使います。scope `media` が必要です。

```sh
photo=$(pub -o /dev/null -w '%header{location}' "$PUB/media" -F 'file=@photo.jpg')
pub -i "$PUB/micropub" --json '{
  "type": ["h-entry"],
  "properties": {
    "content": ["コメント"],
    "photo": [{"value": "'"$photo"'", "alt": "画像の説明"}]
  }
}'
```

### SNS へ配信する

`mp-syndicate-to[]` に配信先を指定します。指定しなければ配信しません。

```sh
pub -i "$PUB/micropub" \
  --data-urlencode 'content=SNS にも送る投稿' \
  --data-urlencode 'mp-syndicate-to[]=bluesky' \
  --data-urlencode 'mp-syndicate-to[]=pleroma'
```

指定できる値は `q=syndicate-to` で確認できます。認証情報が設定されていない配信先を指定すると 400 になり、投稿も保存しません。

配信は応答を返した後に行います。201 は投稿を保存したことを表し、配信の成功は表しません。結果は[配信状態](#配信の確認と再試行)で確認します。

### 二重投稿を防ぐ

`Idempotency-Key` ヘッダーに、投稿ごとに異なる値を付けます。通信が切れて結果が分からないとき、同じキーで送り直せば、投稿は1つしか作られません。

```sh
key=$(openssl rand -hex 16)
pub -i "$PUB/micropub" -H "Idempotency-Key: $key" --data-urlencode 'content=一度だけ投稿する'
pub -i "$PUB/micropub" -H "Idempotency-Key: $key" --data-urlencode 'content=一度だけ投稿する'
```

2回目も 201 と同じ URL が返ります。内容は比較しないので、別の投稿に同じキーを使わないでください。

### 更新、削除、復元

更新は JSON だけです。値は必ず配列にします。成功すると 204 が返ります。

```sh
post=$(pub -o /dev/null -w '%header{location}' "$PUB/micropub" --data-urlencode 'content=更新前' --data-urlencode 'category[]=test')

# 本文を置き換え、分類を追加する
pub -i "$PUB/micropub" --json '{"action": "update", "url": "'"$post"'", "replace": {"content": ["更新後"]}, "add": {"category": ["memo"]}}'

# 分類を1つ取り除く
pub -i "$PUB/micropub" --json '{"action": "update", "url": "'"$post"'", "delete": {"category": ["test"]}}'

# プロパティごと取り除く
pub -i "$PUB/micropub" --json '{"action": "update", "url": "'"$post"'", "delete": ["category"]}'

# 後から SNS へ配信する
pub -i "$PUB/micropub" --json '{"action": "update", "url": "'"$post"'", "mp-syndicate-to": ["bluesky"]}'
```

削除と復元:

```sh
pub -i "$PUB/micropub" --data-urlencode 'action=delete' --data-urlencode "url=$post"
pub -i "$PUB/micropub" --data-urlencode 'action=undelete' --data-urlencode "url=$post"
```

- 更新と削除は、配信済みの SNS の投稿に反映されません。SNS 側で操作してください。
- 削除しても、添付した画像の URL は開けるままです。画像を削除する API はありません。消すには R2 のオブジェクトを削除します（[deploy.md](deploy.md#画像を消す)）。
- 削除で取り消された配信は、復元しても再開しません。再開するには、更新で `mp-syndicate-to` を指定し直します。

### 問い合わせ

```sh
# 設定（Media Endpoint、配信先、種別）
pub "$PUB/micropub?q=config"
pub "$PUB/micropub?q=syndicate-to"
pub "$PUB/micropub?q=category"

# 投稿の取得
pub -G "$PUB/micropub" -d q=source --data-urlencode "url=$post"
pub -G "$PUB/micropub" -d q=source --data-urlencode "url=$post" --data-urlencode 'properties[]=content' --data-urlencode 'properties[]=published'

# 投稿の一覧（新しい順）
pub "$PUB/micropub?q=source&limit=5"
```

一覧に続きがあると、応答に `paging.before` が入ります。その値を `before` に指定すると、続きを取得します。

### 配信の確認と再試行

```sh
pub "$PUB/deliveries"
pub "$PUB/deliveries?status=failed"
```

`status` は `pending`、`delivering`、`succeeded`、`failed`、`canceled` です。`last_error` に失敗の理由が入ります。

一時的な失敗は、合計5回まで自動で再試行します。`failed` になった配信は、原因を直してから、`id` を指定して再試行します。

```sh
id=<配信の ID>
pub -i -X POST "$PUB/deliveries/$id/retry"
```

受け付けると 202 が返ります。`failed` でない配信は 409 になります。

`Pleroma に投稿済みかどうかを確認できませんでした` で失敗した場合は、Pleroma に投稿があるかを先に確認してください。

### 更新通知

ブログの記事を公開したことを SNS に知らせます。scope `announce` が必要です。

```sh
pub -i "$PUB/announce" \
  --data-urlencode 'url=https://chroju.dev/blog/<slug>' \
  --data-urlencode 'title=記事のタイトル'
```

- 対象のホストは、`pub/wrangler.jsonc` の `ANNOUNCE_HOSTS`（`chroju.dev` と `chroju.hatenablog.jp`）だけです。
- `targets[]` を省くと、`ANNOUNCE_TARGETS` のうち設定済みの配信先すべてに送ります。
- 新しい URL には 202、受付済みの URL には 200 が返ります。200 のときは何も送りません。
- Pub は、記事が新しいかどうかを判断しません。過去の記事でも、初めての URL なら SNS に投稿します。

## ユーザースクリプト

`Alt+Shift+P` で、開いているページをブックマークとして記録します。確認画面は出しません。[Tampermonkey](https://www.tampermonkey.net/) か [Violentmonkey](https://violentmonkey.github.io/) で使います。

トークンはスクリプトの本文に書かず、拡張機能の保存領域に置きます。`GM_xmlhttpRequest` は拡張機能から送信するため、トークンはページに渡らず、[同一オリジンの制限も受けません](https://violentmonkey.github.io/api/gm/#gm_xmlhttprequest)。

```js
// ==UserScript==
// @name         Pub に記録
// @namespace    https://chroju.dev/
// @version      1.0.0
// @description  Alt+Shift+P で、開いているページを chroju.dev/pub に記録する
// @match        *://*/*
// @exclude      https://chroju.dev/pub*
// @exclude      https://mail.google.com/*
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_notification
// @connect      chroju.dev
// ==/UserScript==

(() => {
  'use strict'

  const ENDPOINT = 'https://chroju.dev/pub/micropub'
  // SNS にも配信するなら ['bluesky', 'pleroma'] のように指定する
  const SYNDICATE_TO = []

  // 同じページで続けて押しても、投稿を1つにする
  const keys = new Map()
  const notify = (text) => GM_notification({ title: 'Pub', text })

  GM_registerMenuCommand('Pub のトークンを設定', () => {
    const token = prompt('create だけを許可したトークン')
    if (token) GM_setValue('token', token.trim())
  })

  function record() {
    const token = GM_getValue('token', '')
    if (!token) return notify('拡張機能のメニューからトークンを設定してください')

    const url = location.href
    if (!keys.has(url)) keys.set(url, `userscript-${Date.now()}-${Math.random().toString(36).slice(2)}`)

    const data = new URLSearchParams({ h: 'entry', 'bookmark-of': url, name: document.title })
    for (const target of SYNDICATE_TO) data.append('mp-syndicate-to[]', target)

    GM_xmlhttpRequest({
      method: 'POST',
      url: ENDPOINT,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': keys.get(url),
      },
      data: data.toString(),
      anonymous: true,
      timeout: 15000,
      onload: ({ status, responseText }) => {
        if (status === 201) return notify('記録しました')
        let reason = `HTTP ${status}`
        try {
          reason = JSON.parse(responseText).error_description || reason
        } catch {}
        notify(`記録できませんでした: ${reason}`)
      },
      onerror: () => notify('通信に失敗しました。もう一度押してください'),
      ontimeout: () => notify('応答がありません。もう一度押してください'),
    })
  }

  document.addEventListener('keydown', (event) => {
    // isTrusted を確かめ、ページのスクリプトが作ったキー操作では投稿しない
    if (!event.isTrusted || event.repeat) return
    if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && event.code === 'KeyP') {
      event.preventDefault()
      record()
    }
  }, true)
})()
```

設定:

1. `create` だけを許可したトークンを発行します。
2. 拡張機能で新しいスクリプトを作り、上のコードを貼り付けて保存します。
3. `https://chroju.dev/` を開き、拡張機能のメニューから「Pub のトークンを設定」を選んで、トークンを入力します。入力欄はページ上に開くため、ほかのサイトでは設定しないでください。
4. 記録したいページで `Alt+Shift+P` を押します。

注意:

- 確認がないため、社内のページや、URL を知っていれば開ける共有ページも、押せばすぐに公開されます。記録したくないサイトは `@exclude` に加えてください。
- Pub が拒否するのは、認証情報らしい項目を含む URL、IP アドレス、ローカルのホスト名だけです。内容が非公開かどうかは判断できません。
- `@connect chroju.dev` は、送信先を chroju.dev とそのサブドメインに限る指定です（[Tampermonkey の説明](https://www.tampermonkey.net/documentation.php?q=connect)）。Violentmonkey の[メタデータの説明](https://violentmonkey.github.io/api/metadata-block/)には `@connect` がなく、送信先が制限されるかは未確認です。
- 誤って記録したら、`delete` を許可したトークンで削除します。
- 種別を変えるには、`bookmark-of` を `read-of`、`watch-of`、`listen-of` に変えます。

## ブックマークレット

**注意: ブックマークレットは、開いているページの中で動きます。ページのスクリプトはトークンを読み取れます。** 使えるのは `create` だけを許可したトークンです。読み取られると、第三者が Pub に投稿し、SNS に配信することもできます。拡張機能を使える環境では、ユーザースクリプトを使ってください。

ページの Content Security Policy（CSP）が chroju.dev への接続を禁じていると、送信できません。回避する方法はありません。

`<トークン>` を置き換え、全体を1行のままブックマークの URL に登録します。

```text
javascript:(()=>{fetch('https://chroju.dev/pub/micropub',{method:'POST',headers:{Authorization:'Bearer <トークン>'},body:new URLSearchParams({h:'entry','bookmark-of':location.href,name:document.title})}).then(async r=>alert(r.ok?'記録しました':'記録できませんでした: '+(await r.json()).error_description)).catch(()=>alert('送信できませんでした。通信の失敗か、ページの CSP による制限です'))})()
```

ブックマークは、ブラウザの同期機能でほかの端末やサービスにも保存されます。不審な投稿を見つけたら、すぐにトークンを無効にしてください。

## Android（HTTP Shortcuts）

[HTTP Shortcuts](https://http-shortcuts.rmy.ch/) を使うと、Android の共有メニューから投稿できます。画面の名前は、アプリの[ソースコード](https://github.com/Waboodoo/HTTP-Shortcuts)にある日本語の表記です。実機での動作は未確認です。

トークンは `create` だけを許可したものを発行します。写真の投稿にも `media` は要りません。

### URL とテキストを共有する

共有された文字列は[グローバル変数で受け取ります](https://github.com/Waboodoo/HTTP-Shortcuts/blob/develop/docs/variables.md#sharing)。

1. 右上のメニューから「グローバル変数」を開き、「固定変数」を2つ作ります。どちらも「高度な設定」の「「共有する…」から値の受け取りを許可する」を有効にします。

   | 変数名 | 共有から受信したデータ |
   |---|---|
   | `shared_text` | テキストのみ |
   | `shared_title` | タイトルのみ |

2. 通常の HTTP ショートカットを作り、次のように設定します。

   | 項目 | 値 |
   |---|---|
   | Method | `POST` |
   | URL | `https://chroju.dev/pub/micropub` |
   | 認証 → 認証方法 | ベアラー(Bearer)認証。トークンを入力します |
   | リクエスト ボディのタイプ | パラメーター (x-www-form-urlencoded) |
   | レスポンスの取り扱い（成功時） | カスタムメッセージを表示。例「記録しました」 |
   | レスポンスの取り扱い（失敗時） | 詳細なエラーメッセージを表示 |

3. パラメーターを追加します。変数は、入力欄の `{}` ボタンから選びます。

   | パラメーター名 | 値 |
   |---|---|
   | `h` | `entry` |
   | `bookmark-of` | 変数 `shared_text` |
   | `name` | 変数 `shared_title` |

4. ブラウザの共有メニューで HTTP Shortcuts を選び、作ったショートカットを選びます。

テキストをメモとして投稿するショートカットは、手順3を `h` = `entry`、`content` = 変数 `shared_text` に変えて別に作ります。

- 読んだ記事などを記録するには、`bookmark-of` を `read-of`、`watch-of`、`listen-of` に変えます。
- SNS にも配信するには、`mp-syndicate-to[]` = `bluesky` のようなパラメーターを加えます。
- タイトルを渡さないアプリでは `name` が空になります。空の項目は無視され、Pub がページのタイトルを取得します。
- 「タイトル URL」のように URL 以外の文字も渡すアプリでも使えます。URL が1つだけなら、Pub が URL とタイトルに分けます。`name` に値があれば、そちらがタイトルになります。
- URL が複数ある文字列は、`bookmark-of` の全体が URL のないタイトルとして記録されます。その場合は、メモのショートカットを使ってください。
- 「トリガー＆実行の設定」で[ダイレクト共有](https://github.com/Waboodoo/HTTP-Shortcuts/blob/develop/docs/advanced.md#share-text)を有効にすると、共有メニューに直接表示されます（Android 11 以降）。

### 写真を共有する

[ファイルの共有](https://github.com/Waboodoo/HTTP-Shortcuts/blob/develop/docs/advanced.md#share-files)に対応しています。別のショートカットを作り、Method、URL、認証、レスポンスの取り扱いは上と同じにします。

1. リクエスト ボディのタイプを「パラメーター (form-data)」にします。
2. パラメーターを追加します。

   | 形式 | パラメーター名 | 値 |
   |---|---|---|
   | テキスト | `h` | `entry` |
   | 1つのファイル | `photo` | 共有したファイル |

3. ギャラリーの共有メニューで HTTP Shortcuts を選び、作ったショートカットを選びます。

代替テキストを付けるには、テキストのパラメーター `mp-photo-alt` を加えます。HEIC で保存された写真は 400 になるため、カメラの保存形式を JPEG にしてください。位置情報などのメタデータは、Pub が保存前に取り除きます。

## ブログの更新通知

Pub はブログを監視しません。記事を公開した側から `/pub/announce` を呼びます。どちらの方法も `announce` だけを許可したトークンを使います。

### GitHub Actions（chroju.dev/blog）

次の例は有効にしていません。使うには、リポジトリの Secret `PUB_ANNOUNCE_TOKEN` にトークンを登録し、このジョブを `.github/workflows/deploy.yml` の `jobs:` に加えます。

新しい記事は、push の前後の `posts/*.md` を比べて選びます。対象は、push 後に公開されていて、push 前には存在しないか `draft: true` だった記事です。既存の記事の修正は対象になりません。[`github.event.before`](https://docs.github.com/en/webhooks/webhook-events-and-payloads#push) は push 前のコミットです。

```yaml
  announce:
    # 記事を公開し終えてから通知する。手動実行では比較する相手がないため動かさない
    needs: deploy
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0

      - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6.5.0
        with:
          node-version: 24
          cache: npm

      - run: npm ci

      - name: Announce new posts
        env:
          BEFORE: ${{ github.event.before }}
          AFTER: ${{ github.sha }}
          PUB_ANNOUNCE_TOKEN: ${{ secrets.PUB_ANNOUNCE_TOKEN }}
        run: |
          node --input-type=module <<'JS'
          import { execFileSync } from 'node:child_process'
          import matter from 'gray-matter'

          const { BEFORE, AFTER, PUB_ANNOUNCE_TOKEN } = process.env
          const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })
          const read = (commit, path) => matter(git('show', `${commit}:${path}`)).data

          const list = (filter) =>
            git('diff', '--name-only', '--no-renames', '-z', `--diff-filter=${filter}`, BEFORE, AFTER, '--', 'posts/*.md')
              .split('\0')
              .filter(Boolean)
          const published = [
            ...list('A').filter((path) => read(AFTER, path).draft !== true),
            ...list('M').filter((path) => read(BEFORE, path).draft === true && read(AFTER, path).draft !== true),
          ]

          for (const path of published) {
            const slug = path.replace(/^posts\/(.*)\.md$/, '$1')
            const url = `https://chroju.dev/blog/${encodeURIComponent(slug)}`
            const title = String(read(AFTER, path).title ?? slug)
            const response = await fetch('https://chroju.dev/pub/announce', {
              method: 'POST',
              headers: { Authorization: `Bearer ${PUB_ANNOUNCE_TOKEN}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ url, title }),
            })
            console.log(response.status, url)
            if (!response.ok) {
              console.error(await response.text())
              process.exitCode = 1
            }
          }
          JS
```

- ファイル名を変えると URL も変わるため、新しい記事として通知します。通知したくないときは、このジョブを止めてから push してください。
- 途中で失敗したら、このジョブを再実行します。受付済みの URL は送り直されません。
- ブログのデプロイが失敗した push の記事は、次の push では選ばれません。失敗した実行を再実行するか、[curl](#更新通知) で通知します。

### はてなブログ（IFTTT）

はてなブログは `https://chroju.hatenablog.jp/rss` で[最新30件の RSS を配信しています](https://help.hatenablog.com/entry/feed)。IFTTT の RSS のトリガーで新しい記事を受け取り、Webhooks のアクションで通知します。

| 設定 | 値 |
|---|---|
| If This | RSS Feed → [New feed item](https://ifttt.com/channels/feed/triggers/5-new-feed-item) |
| Feed URL | `https://chroju.hatenablog.jp/rss` |
| Then That | [Webhooks](https://help.ifttt.com/hc/en-us/articles/115010230347-The-Webhooks-Service) → Make a web request |
| URL | `https://chroju.dev/pub/announce` |
| Method | `POST` |
| Content Type | `application/x-www-form-urlencoded` |
| Additional Headers | `Authorization: Bearer <トークン>` |
| Body | `url=<<<{{EntryUrl}}>>>&title=<<<{{EntryTitle}}>>>` |

次の点は未確認です。設定した後、最初の記事で結果を確かめてください。

- `<<<` と `>>>` で囲むと、記号が Content Type に合わせて変換されること。変換されないと、`&` を含むタイトルが途中で切れます。
- `EntryUrl` に元の記事の URL が入ること。短縮 URL などが入ると、Pub はホストが対象外として 400 を返し、SNS には投稿しません。
- 設定した時点で既にある記事が、新しい記事として扱われないこと。
- 無料プランで使えること。RSS のトリガーには Pro の表示があります。確認の間隔は、無料プランで1時間、Pro で5分とされています。

IFTTT が使えないときは、記事を公開した後に [curl](#更新通知) か HTTP Shortcuts で通知します。

## エラーが返ったとき

エラーの本文は `{"error": "...", "error_description": "..."}` です。`error_description` をそのまま利用者に表示してください。何も保存されていません（500 と、応答を受け取れなかった場合を除く）。

| 状態 | クライアントの動作 |
|---|---|
| 400 | 自動で再試行しません。内容を直してから送り直します |
| 401、403 | トークンか scope の誤りです。設定を直すまで送りません |
| 409 | 最新の内容を `q=source` で取得し、更新をやり直します |
| 413 | 画像か本文を小さくします |
| 500、応答なし | 保存されている可能性があります。同じ `Idempotency-Key` で送り直します |
| 503 | 画像変換の月間上限か、配信先の設定漏れです。直ちに再試行しても成功しません |

「URL に認証情報らしい項目が含まれています」という 400 は、URL を公開すると第三者に使われるおそれがあることを示します。

- クライアント側で項目を自動的に削って送り直さないでください。別のページを指したり、壊れた URL になったりします。
- そのページに固定リンクか「共有」用の URL があれば、それを使います。
- URL を載せずに記録するなら、`bookmark-of` にタイトルだけを指定します。
- 問題のない URL が拒否された場合も、検査を外す指定はありません。`session` のように名前だけで決められない項目は、値が長いと拒否されます。

`mp-syndicate-to` に未知の配信先を指定した 400 は、SNS の認証情報が未設定のときにも返ります。

## ローカルで試す

`pub/.dev.vars` を作り、試験用のトークンを登録します。このファイルは gitignore の対象です。

```text
PUB_TOKENS='[{"name":"local","sha256":"<トークンのハッシュ>","scopes":["create","update","delete","media","read","deliver","announce"]}]'
```

```sh
npm run pub:dev
```

`http://localhost:8787/pub` で動きます。curl の例は `PUB=http://localhost:8787/pub` にすると使えます。

- 応答の `Location` は `http://localhost:8787/...` になりますが、`url` と `photo` に指定する URL は `https://chroju.dev/...` に直す必要があります。`wrangler dev` が応答のヘッダーを書き換えるためです。
- **SNS の認証情報を `.dev.vars` に書くと、ローカルからでも実際に投稿されます。** 書かなければ、`mp-syndicate-to` の指定は 400、更新通知は 503 になります。
