-- Add monthly spending budget & daily 22:00 GMT+7 digest settings to telegram_bots
ALTER TABLE telegram_bots ADD COLUMN monthly_budget_vnd INTEGER NOT NULL DEFAULT 0;
ALTER TABLE telegram_bots ADD COLUMN daily_digest_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE telegram_bots ADD COLUMN last_digest_date TEXT;

-- Personal debt / IOU ledger managed via Telegram Bot (/no)
CREATE TABLE IF NOT EXISTS telegram_debts (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'receivable' CHECK (kind IN ('receivable', 'payable')),
  person_name TEXT NOT NULL,
  amount INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'settled')),
  created_at TEXT NOT NULL,
  settled_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_telegram_debts_ws_status
  ON telegram_debts(workspace_id, status, created_at DESC);
