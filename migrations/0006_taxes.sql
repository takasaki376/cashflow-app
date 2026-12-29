-- Taxes paid by card on fixed months (住民税・固定資産税・所得税),
-- separate from recurrence rules: payment months are fixed per kind in
-- code (src/shared/tax.ts) and only the amount is entered each year,
-- per installment. Each installment stacks onto the selected card's
-- billing cycle like a recurring card charge; no bank row is created.
CREATE TABLE IF NOT EXISTS tax_settings (
  kind TEXT PRIMARY KEY,
  card_id TEXT REFERENCES cards(id)
);
CREATE TABLE IF NOT EXISTS tax_payments (
  kind TEXT NOT NULL,
  fiscal_year INTEGER NOT NULL,
  installment INTEGER NOT NULL,
  amount_yen INTEGER NOT NULL,
  PRIMARY KEY (kind, fiscal_year, installment)
);
