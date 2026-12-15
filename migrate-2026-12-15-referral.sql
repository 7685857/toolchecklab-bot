CREATE TABLE IF NOT EXISTS referral_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
  source TEXT NOT NULL, tenant_id INTEGER,
  is_new_user INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ref_source_time ON referral_events(source, created_at);
CREATE INDEX IF NOT EXISTS idx_ref_user ON referral_events(user_id);
