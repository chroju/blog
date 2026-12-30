-- 時刻はすべて UNIX ミリ秒

CREATE TABLE posts (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('note', 'bookmark', 'read', 'watch', 'listen', 'photo')),
  -- 正規化済みの mf2 の properties
  properties TEXT NOT NULL CHECK (json_valid(properties)),
  -- 指定された日時の文字列（オフセット付き）。並び替えには published_at を使う
  published TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  idempotency_key TEXT UNIQUE,
  -- 変更のたびに変わる一意な値。同時に行われた変更の一方だけを成功させる
  revision TEXT NOT NULL,
  -- h-cite の中で指定されていないタイトルを持つプロパティ（bookmark-of など）。
  -- 自動で補ったか、投稿の name から付けたもので、後から指定された name で置き換えてよい
  derived_name TEXT
);
CREATE INDEX posts_timeline ON posts (published_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX posts_type_timeline ON posts (type, published_at DESC, id DESC) WHERE deleted_at IS NULL;

CREATE TABLE announcements (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  summary TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE deliveries (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL CHECK (source_type IN ('post', 'announcement')),
  source_id TEXT NOT NULL,
  target TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivering', 'succeeded', 'failed', 'canceled')),
  -- 最初の試行前に確定した送信内容。再試行でも同じ内容を使う
  payload TEXT CHECK (payload IS NULL OR json_valid(payload)),
  remote_key TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  lease_until INTEGER,
  first_attempt_at INTEGER,
  -- 1 なら、直前の試行が SNS に届いたか不明
  uncertain INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  remote_id TEXT,
  remote_url TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (source_type, source_id, target)
);
CREATE INDEX deliveries_status ON deliveries (status, next_attempt_at);

CREATE TABLE delivery_attempts (
  id INTEGER PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES deliveries (id),
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  outcome TEXT,
  error TEXT
);
CREATE INDEX delivery_attempts_delivery ON delivery_attempts (delivery_id, started_at);

CREATE TABLE media (
  id TEXT PRIMARY KEY,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE service_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL CHECK (json_valid(value)),
  updated_at INTEGER NOT NULL
);
