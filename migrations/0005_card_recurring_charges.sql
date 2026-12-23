-- Recurring expenses charged to a card (e.g. NISA tsumitate, subscriptions).
-- The rule keeps account_id = the card's payment account to satisfy the
-- existing CHECK, but generation branches on card_id and creates no bank
-- transaction: the amount stacks onto the card cycle's planned total.
ALTER TABLE recurrence_rules ADD COLUMN card_id TEXT REFERENCES cards(id);
-- How an actual usage item is allocated when recorded:
-- 'variable' deducts from the variable part, 'recurring' confirms the
-- forecast amount of the linked recurring rule occurrence for that cycle.
ALTER TABLE card_usage_items ADD COLUMN allocation TEXT NOT NULL DEFAULT 'variable';
ALTER TABLE card_usage_items ADD COLUMN recurrence_rule_id TEXT;
ALTER TABLE card_usage_items ADD COLUMN occurrence_date TEXT;
