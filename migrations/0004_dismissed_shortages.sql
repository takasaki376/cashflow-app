-- Shortage warnings the user has confirmed and chosen not to see again
-- for that account and month (e.g. a month that cannot reach the minimum).
CREATE TABLE IF NOT EXISTS dismissed_shortages (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  ym TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (account_id, ym)
);
