-- Allow a recurrence rule to generate confirmed rows (e.g. installment
-- payments whose amount is fixed). The original default_status column has a
-- CHECK limited to estimate/forecast, so the status lives in a new column
-- without that check; the old column is kept for compatibility.
ALTER TABLE recurrence_rules ADD COLUMN default_status_v2 TEXT;
UPDATE recurrence_rules SET default_status_v2 = default_status;
