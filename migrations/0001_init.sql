-- Cashflow app schema (Cloudflare D1 / SQLite).
-- Dates are YYYY-MM-DD strings; amounts are integer yen.
-- Single-user app: access control is Cloudflare Access + API email check.

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  display_order INTEGER NOT NULL DEFAULT 0,
  color TEXT,
  base_date TEXT NOT NULL,
  base_balance_yen INTEGER NOT NULL DEFAULT 0,
  minimum_balance_yen INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  note TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('income','expense')),
  display_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE recurrence_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('income','expense','transfer')),
  account_id TEXT REFERENCES accounts(id),
  from_account_id TEXT REFERENCES accounts(id),
  to_account_id TEXT REFERENCES accounts(id),
  category_id TEXT REFERENCES categories(id),
  interval_months INTEGER NOT NULL DEFAULT 1,
  day_of_month INTEGER NOT NULL DEFAULT 1,
  is_month_end INTEGER NOT NULL DEFAULT 0,
  start_date TEXT NOT NULL,
  end_date TEXT,
  max_occurrences INTEGER,
  business_day_adjustment TEXT NOT NULL DEFAULT 'none'
    CHECK (business_day_adjustment IN ('none','previous','next')),
  default_status TEXT NOT NULL DEFAULT 'forecast'
    CHECK (default_status IN ('estimate','forecast')),
  is_active INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((kind = 'transfer' AND from_account_id IS NOT NULL AND to_account_id IS NOT NULL
          AND from_account_id <> to_account_id AND account_id IS NULL)
      OR (kind <> 'transfer' AND account_id IS NOT NULL
          AND from_account_id IS NULL AND to_account_id IS NULL))
);

CREATE TABLE recurrence_rule_amounts (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL REFERENCES recurrence_rules(id),
  effective_from TEXT NOT NULL,
  amount_yen INTEGER NOT NULL CHECK (amount_yen >= 1),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (rule_id, effective_from)
);

CREATE TABLE transactions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('income','expense','transfer','adjustment')),
  scheduled_date TEXT NOT NULL,
  nominal_date TEXT,
  account_id TEXT REFERENCES accounts(id),
  from_account_id TEXT REFERENCES accounts(id),
  to_account_id TEXT REFERENCES accounts(id),
  amount_yen INTEGER NOT NULL,
  name TEXT NOT NULL,
  category_id TEXT REFERENCES categories(id),
  note TEXT,
  amount_breakdown_note TEXT,
  status TEXT NOT NULL DEFAULT 'forecast'
    CHECK (status IN ('estimate','forecast','confirmed','actual','cancelled')),
  recurrence_rule_id TEXT REFERENCES recurrence_rules(id),
  occurrence_index INTEGER,
  is_overridden INTEGER NOT NULL DEFAULT 0,
  base_amount_yen INTEGER,
  source TEXT NOT NULL DEFAULT 'manual',
  source_ref TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  deleted_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((kind = 'transfer' AND from_account_id IS NOT NULL AND to_account_id IS NOT NULL
          AND from_account_id <> to_account_id AND account_id IS NULL)
      OR (kind <> 'transfer' AND account_id IS NOT NULL
          AND from_account_id IS NULL AND to_account_id IS NULL)),
  CHECK (kind = 'adjustment' OR amount_yen >= 1)
);
CREATE UNIQUE INDEX idx_tx_rule_occurrence
  ON transactions (recurrence_rule_id, occurrence_index)
  WHERE recurrence_rule_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX idx_tx_date ON transactions (scheduled_date) WHERE deleted_at IS NULL;
CREATE INDEX idx_tx_account ON transactions (account_id, scheduled_date);

CREATE TABLE tags (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);
CREATE TABLE transaction_tags (
  transaction_id TEXT NOT NULL REFERENCES transactions(id),
  tag_id TEXT NOT NULL REFERENCES tags(id),
  PRIMARY KEY (transaction_id, tag_id)
);

CREATE TABLE cards (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  payment_account_id TEXT NOT NULL REFERENCES accounts(id),
  closing_day INTEGER NOT NULL,
  payment_day INTEGER NOT NULL,
  payment_month_offset INTEGER NOT NULL DEFAULT 1,
  business_day_adjustment TEXT NOT NULL DEFAULT 'next'
    CHECK (business_day_adjustment IN ('none','previous','next')),
  default_planned_yen INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE card_billing_cycles (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id),
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  payment_date TEXT NOT NULL,
  planned_yen INTEGER NOT NULL DEFAULT 0,
  confirmed_yen INTEGER,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','closed','confirmed','paid')),
  payment_transaction_id TEXT REFERENCES transactions(id),
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (card_id, period_end)
);

CREATE TABLE card_usage_items (
  id TEXT PRIMARY KEY,
  cycle_id TEXT NOT NULL REFERENCES card_billing_cycles(id),
  used_date TEXT NOT NULL,
  merchant TEXT NOT NULL,
  amount_yen INTEGER NOT NULL, -- negative = refund / cancellation
  category_id TEXT REFERENCES categories(id),
  note TEXT,
  source TEXT NOT NULL DEFAULT 'manual'
    CHECK (source IN ('manual','muse_browser','csv_import')),
  dedupe_key TEXT NOT NULL,
  deleted_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_usage_cycle ON card_usage_items (cycle_id) WHERE deleted_at IS NULL;
CREATE INDEX idx_usage_dedupe ON card_usage_items (dedupe_key) WHERE deleted_at IS NULL;

CREATE TABLE holiday_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  rule_type TEXT NOT NULL CHECK (rule_type IN ('fixed','nth_weekday','last_weekday','specific_date')),
  month INTEGER,
  day INTEGER,
  weekday INTEGER,
  nth INTEGER,
  specific_date TEXT,
  valid_from_year INTEGER,
  valid_to_year INTEGER,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE holiday_exceptions (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  exception_type TEXT NOT NULL CHECK (exception_type IN ('add_holiday','make_business_day')),
  name TEXT,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE holiday_dates (
  date TEXT PRIMARY KEY,
  name TEXT
);

CREATE TABLE balance_checks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  checked_date TEXT NOT NULL,
  actual_balance_yen INTEGER NOT NULL,
  calculated_balance_yen INTEGER NOT NULL,
  difference_yen INTEGER NOT NULL,
  adjustment_transaction_id TEXT REFERENCES transactions(id),
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE reference_items (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'memo',
  title TEXT NOT NULL,
  expected_date TEXT,
  amount_yen INTEGER,
  note TEXT,
  converted_transaction_id TEXT REFERENCES transactions(id),
  converted_rule_id TEXT REFERENCES recurrence_rules(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Repair reserve fund: cumulative total only; never part of account balances.
CREATE TABLE reserve_fund_entries (
  id TEXT PRIMARY KEY,
  entry_date TEXT NOT NULL,
  amount_yen INTEGER NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  account_id TEXT REFERENCES accounts(id),
  first_below_date TEXT,
  shortage_yen INTEGER,
  is_read INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  read_at TEXT
);
CREATE INDEX idx_notifications_unread ON notifications (is_read, created_at);

CREATE TABLE notification_states (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  first_below_date TEXT,
  shortage_yen INTEGER,
  notified_at TEXT,
  resolved_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  keys_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE import_batches (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  summary TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE import_issues (
  id TEXT PRIMARY KEY,
  batch_id TEXT REFERENCES import_batches(id),
  issue_type TEXT NOT NULL,
  sheet_name TEXT,
  cell_ref TEXT,
  detail TEXT,
  resolution TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
