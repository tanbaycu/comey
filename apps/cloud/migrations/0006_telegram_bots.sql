CREATE TABLE IF NOT EXISTS telegram_bots (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  bot_username TEXT,
  bot_token_enc TEXT NOT NULL,
  webhook_token_hash TEXT NOT NULL UNIQUE,
  secret_header_enc TEXT NOT NULL,
  allowed_chat_ids TEXT,
  default_bank_account_id TEXT REFERENCES bank_accounts(id) ON DELETE SET NULL,
  notify_incoming INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_webhook_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telegram_bots_workspace
  ON telegram_bots(workspace_id, created_at DESC);
