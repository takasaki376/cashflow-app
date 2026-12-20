-- DEMO SEED with fictional data only. Do NOT apply to production.
-- Apply locally: wrangler d1 execute cashflow-db --local --file=db/seed-demo.sql
INSERT INTO accounts (id, name, display_order, base_date, base_balance_yen, minimum_balance_yen) VALUES
  ('acc-demo-1', 'デモ銀行A', 1, '2026-12-20', 842300, 100000),
  ('acc-demo-2', 'デモ銀行B', 2, '2026-12-20', 391200, 50000);
INSERT INTO categories (id, name, kind, display_order) VALUES
  ('cat-salary', '給与', 'income', 1),
  ('cat-card', 'カード支払い', 'expense', 1),
  ('cat-loan', 'ローン返済', 'expense', 2);
