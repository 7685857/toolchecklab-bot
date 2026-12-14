CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL DEFAULT '@yourchannel',
  user_id INTEGER NOT NULL, username TEXT, text TEXT NOT NULL DEFAULT '', edited_text TEXT,
  media_type TEXT, media_file_id TEXT, media_json TEXT, media_group_id TEXT,
  anonymous INTEGER NOT NULL DEFAULT 0, fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','scheduled','published','failed','cancelled','withdrawn')),
  scheduled_at INTEGER, published_at INTEGER, message_id INTEGER,
  publish_error TEXT, retry_count INTEGER NOT NULL DEFAULT 0,
  tags TEXT, button_text TEXT, button_url TEXT, reject_reason TEXT,
  created_at INTEGER NOT NULL, reviewed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sub_status ON submissions(status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_sub_user_time ON submissions(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sub_fp ON submissions(fingerprint, created_at);
CREATE TABLE IF NOT EXISTS subscriber_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL,
  count INTEGER NOT NULL, taken_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS banned_users (user_id INTEGER PRIMARY KEY, banned_at INTEGER NOT NULL);
