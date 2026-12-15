CREATE TABLE IF NOT EXISTS tenants (
  id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL UNIQUE,
  username TEXT, title TEXT, added_by INTEGER, submit_guide TEXT, footer_text TEXT,
  active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tenants_username ON tenants(username) WHERE username IS NOT NULL;
CREATE TABLE IF NOT EXISTS user_prefs (
  user_id INTEGER PRIMARY KEY, tenant_id INTEGER, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER,
  channel_id TEXT NOT NULL DEFAULT '@yourchannel',
  user_id INTEGER NOT NULL, username TEXT, text TEXT NOT NULL DEFAULT '', edited_text TEXT,
  media_type TEXT, media_file_id TEXT, media_json TEXT, media_group_id TEXT,
  anonymous INTEGER NOT NULL DEFAULT 1, fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','scheduled','published','failed','cancelled','withdrawn')),
  scheduled_at INTEGER, published_at INTEGER, message_id INTEGER,
  publish_error TEXT, retry_count INTEGER NOT NULL DEFAULT 0,
  tags TEXT, button_text TEXT, button_url TEXT, reject_reason TEXT,
  source_message_id INTEGER,
  created_at INTEGER NOT NULL, reviewed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sub_status ON submissions(status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_sub_user_time ON submissions(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sub_fp ON submissions(fingerprint, created_at);
CREATE INDEX IF NOT EXISTS idx_sub_tenant ON submissions(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_sub_source ON submissions(user_id, source_message_id);
CREATE TABLE IF NOT EXISTS subscriber_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT, channel_id TEXT NOT NULL,
  count INTEGER NOT NULL, taken_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS banned_users (
  tenant_id INTEGER NOT NULL DEFAULT 1, user_id INTEGER NOT NULL, banned_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, user_id)
);
CREATE TABLE IF NOT EXISTS message_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
  submission_id INTEGER, tenant_id INTEGER, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_msglog_user_time ON message_log(user_id, created_at);
CREATE TABLE IF NOT EXISTS referral_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
  source TEXT NOT NULL, tenant_id INTEGER,
  is_new_user INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ref_source_time ON referral_events(source, created_at);
CREATE INDEX IF NOT EXISTS idx_ref_user ON referral_events(user_id);
