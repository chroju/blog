# Micropub の対応状況

[W3C Micropub 勧告（2017-05-23）](https://www.w3.org/TR/micropub/)のサーバーの要件と、Pub の実装を比べた表です。仕様は [w3c/Micropub](https://github.com/w3c/Micropub) の `publish/rec/index.html` で確認しました。実装は `pub/src/micropub/`、使い方は [usage.md](usage.md) にあります。

公式の適合性テスト（micropub.rocks）は実行していません。

## 対応している項目

| 仕様 | Pub の動作 |
|---|---|
| [3.1.1](https://www.w3.org/TR/micropub/#form-encoded-and-multipart-requests) form と multipart | 対応。`name[]` は `name` と同じ項目として扱う |
| [3.2](https://www.w3.org/TR/micropub/#reserved-properties) 予約プロパティ | `access_token`、`h`、`action`、`url`、`mp-*` を投稿として保存しない |
| [3.3](https://www.w3.org/TR/micropub/#create) 作成（form） | 対応。`h` を省くと `h-entry` になる |
| [3.3.1](https://www.w3.org/TR/micropub/#uploading-files) ファイルの添付 | `photo` に対応。multipart で直接送るか、URL を指定する。外部の URL の画像はコピーせず、リンクとして保存する |
| [3.3.2](https://www.w3.org/TR/micropub/#json-syntax) JSON による作成 | 対応。`type` を省くと `h-entry` になる。画像の代替テキスト（`{value, alt}`）を含む |
| [3.3.3](https://www.w3.org/TR/micropub/#nested-microformats-objects) 入れ子のオブジェクト | `*-of` の `h-cite` に対応。保存するのは `name`、`url`、`author` |
| [3.3.5](https://www.w3.org/TR/micropub/#unrecognized-properties) 未知のプロパティ | 無視して、残りの内容で投稿を作る |
| [3.3.6](https://www.w3.org/TR/micropub/#response) 作成の応答 | 201 と `Location` |
| [3.4](https://www.w3.org/TR/micropub/#update) 更新 | `replace`、`add`、`delete`（プロパティごと、値ごと）に対応。成功は 204。URL は変わらない |
| [3.5](https://www.w3.org/TR/micropub/#delete) 削除と復元 | `delete` と `undelete` に、form と JSON で対応。成功は 204 |
| [3.6](https://www.w3.org/TR/micropub/#media-endpoint) Media Endpoint | `file` に1件を受け付け、201 と `Location` を返す |
| [3.7.1](https://www.w3.org/TR/micropub/#configuration) `q=config` | `media-endpoint` と `syndicate-to` を返す |
| [3.7.2](https://www.w3.org/TR/micropub/#source-content) `q=source` | `url` と `properties` に対応。`properties` を指定すると `type` を返さない |
| [3.7.3](https://www.w3.org/TR/micropub/#syndication-targets) `q=syndicate-to` | `uid` と `name` を返す。設定済みの配信先だけを含む。`service` と `user` は返さない |
| [4.1](https://www.w3.org/TR/micropub/#examples-of-creating-objects) `mp-syndicate-to` | 作成時に配信先の `uid` を指定する。未知の値は 400。指定がなければ配信しない |
| [3.8](https://www.w3.org/TR/micropub/#error-response) エラー | JSON の `error` と `error_description`。`insufficient_scope` は 401、無効なトークンは 403 |
| [5.1](https://www.w3.org/TR/micropub/#authentication) 認証 | `Authorization` ヘッダーと、ボディの `access_token` |
| [5.3](https://www.w3.org/TR/micropub/#endpoint-discovery) エンドポイントの発見 | `/pub` の `<link rel="micropub">` と `Link` ヘッダー |
| [5.4](https://www.w3.org/TR/micropub/#scope) scope | 操作ごとに必要。`create`、`update`、`delete`、`media` と、独自の `read`、`deliver`、`announce` |

## 仕様と異なる項目

| 仕様 | Pub の動作 | 理由 |
|---|---|---|
| 3.3 作成する型を `type` か `h` で指定する | `h-entry` 以外は 400 | 型の誤りを `h-entry` として公開しない |
| 3.3.5 未知のプロパティは無視して作成する | 認識できる内容が残らないと 400（`like-of` だけの投稿など） | 空の投稿を作らない |
| 3.3.5 同上 | `post-status` が `published` 以外、`visibility` が `public` 以外なら 400 | 下書きや非公開のつもりの内容を公開しない |
| 3.3.1 `photo` は URL も受け付ける | ローカルのホスト名、IP アドレス、認証情報らしい項目を含む URL は 400。`*-of` などの URL、本文の中の URL、タイトルや `category` も同じ。保存されていない Pub の画像の URL も 400 | 意図しない公開を防ぐ |
| 3.6.2 Media Endpoint は Micropub Endpoint と同じトークンを受け付ける | 同じトークンを使うが、scope `media` がなければ 401 | 権限を分ける。画像を直接添付した投稿は `create` だけで作れる |
| 3.4 同じ値への操作の重複は未定義 | 同じプロパティに複数の操作があれば 400 | 結果があいまいになるのを防ぐ |
| 3.4 `replace`、`add`、`delete` のいずれかが必須 | `mp-syndicate-to` だけの更新も受け付ける | 後から配信できるようにする |
| 3.7.2 `q=source` はすべてのプロパティを返す | 保存したプロパティと `url` を返す。SNS の投稿の URL（`syndication`）は返さず、`/pub/deliveries` で返す | 配信状態を投稿と分けて管理する |
| 3.7 `q=source` の権限は定めがない | scope `read` が必要 | `create` だけのトークンで内容を読ませない |

次の値は保存時に変わります。`q=source` では変換後の値を返します。

- `*-of` に指定した URL や文字列は `h-cite` になります。
- `*-of` の文字列が「題 URL」の形なら、URL と題に分けます。
- トップレベルの `name` は、`*-of` の対象にタイトルがなければ、対象のタイトルになります。
- URL から `utm_*`、`fbclid`、`gclid` を取り除きます。
- `published` にオフセットがなければ `+09:00` を付けます。
- `author` の `h-card` は名前だけを残し、複数あれば1つの文字列にまとめます。

## 対応していない項目

| 項目 | 送ったときの動作 |
|---|---|
| HTML の本文（`content` の `html`） | 400 |
| `h-entry` 以外の型（`h-event` など） | 400 |
| `video` と `audio` | URL の指定は無視する。Media Endpoint に送ると 400 |
| `in-reply-to`、`like-of`、`repost-of`、`summary`、`location`、`syndication` など | 無視する。`in-reply-to` と `content` がある投稿はメモになる。`syndication` を加える更新は 204 を返すが、何も変えない |
| 下書き、非公開、予約投稿 | 下書きと非公開は 400。未来の `published` はすぐに公開する |
| 非同期の作成（202） | 常に保存してから 201 を返す |
| 作成の応答の `Link` ヘッダー（`syndication`、`shortlink`） | 返さない |
| IndieAuth、OAuth によるトークンの取得 | できない。`/pub` に `authorization_endpoint` と `token_endpoint` はなく、トークンは手動で発行する。IndieAuth でのログインが必須のクライアントは使えない |
| Media Endpoint からの削除、一覧 | API がない |

## 仕様にない拡張

| 項目 | 内容 |
|---|---|
| `mp-photo-alt` | フォームで代替テキストを指定する。`photo` と順番で対応する |
| フォームの `content[value]`、`photo[value]` のような表記 | JSON のオブジェクトと同じ値として扱う。勧告は対応しないとしている |
| JSON の `properties` の外に置いた `mp-*` | `properties` の中と同じに扱う |
| `Idempotency-Key` ヘッダー | 同じキーの作成には、最初の投稿の URL を返す |
| `q=config` の `post-types` | 対応する種別 |
| `q=category` | 使用中の分類 |
| `url` のない `q=source` | 投稿の一覧。`limit` と `before` に対応する |
| CORS | `/pub/micropub` と `/pub/media` を、すべてのオリジンから使える |
