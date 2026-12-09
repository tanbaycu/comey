-- Track active /qr photo messages sent by Telegram Bots so they auto-delete upon payment
CREATE TABLE IF NOT EXISTS telegram_qr_messages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES telegram_bots(id) ON DELETE CASCADE,
  bank_account_id TEXT NOT NULL REFERENCES bank_accounts(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  expected_amount INTEGER NOT NULL,
  transfer_note TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'deleted', 'expired')),
  matched_tx_id TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  paid_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_tg_qr_pending_lookup
  ON telegram_qr_messages(bank_account_id, status, created_at DESC);

ALTER TABLE telegram_bots ADD COLUMN commands_synced INTEGER NOT NULL DEFAULT 0;
