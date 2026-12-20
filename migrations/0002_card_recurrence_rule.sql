-- Link a card to the recurrence rule whose amount is its 利用予定額
-- (planned usage amount). One card per rule, so the rule's materialized
-- payment rows are the card payment rows (no double counting).
ALTER TABLE cards ADD COLUMN recurrence_rule_id TEXT REFERENCES recurrence_rules(id);
CREATE UNIQUE INDEX idx_cards_recurrence_rule
  ON cards (recurrence_rule_id) WHERE recurrence_rule_id IS NOT NULL;
