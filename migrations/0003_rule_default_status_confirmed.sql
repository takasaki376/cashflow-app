-- Allow a recurrence rule to generate confirmed rows (e.g. installment
-- payments whose amount is fixed), not only estimate/forecast.
PRAGMA foreign_keys=OFF;
CREATE TABLE recurrence_rules_new (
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
    CHECK (default_status IN ('estimate','forecast','confirmed')),
  is_active INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((kind = 'transfer' AND from_account_id IS NOT NULL AND to_account_id IS NOT NULL
          AND from_account_id <> to_account_id AND account_id IS NULL)
      OR (kind <> 'transfer' AND account_id IS NOT NULL
          AND from_account_id IS NULL AND to_account_id IS NULL))
);
INSERT INTO recurrence_rules_new SELECT * FROM recurrence_rules;
DROP TABLE recurrence_rules;
ALTER TABLE recurrence_rules_new RENAME TO recurrence_rules;
PRAGMA foreign_keys=ON;
