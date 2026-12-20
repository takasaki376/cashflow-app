import { Hono } from 'hono';
import { all, first, newId, run, type Env } from './db';
import {
  BusinessCalendar, addDays, addMonths, balanceOn, findShortage, generateOccurrences,
  holidaySetForYear, isSameRecurrenceRule, monthlySummaries, occurrenceToTransaction, planRegeneration,
  previewAmountRevision, previewBulkImport, previewTermination, summarizeCycle, usageDedupeKey,
  type Account, type CardUsageItem, type RecurrenceRule, type Transaction,
} from '../src/shared';

const app = new Hono<{ Bindings: Env }>();

/**
 * Auth: Cloudflare Access in front of the Worker injects
 * `Cf-Access-Authenticated-User-Email`. In production we require it to match
 * ALLOWED_EMAIL. Local development (ENVIRONMENT != "production") bypasses the
 * check so `wrangler dev` / Vite proxy works without Access.
 * NEVER deploy with ENVIRONMENT != "production".
 */
app.use('/api/*', async (c, next) => {
  if (c.env.ENVIRONMENT === 'production') {
    const email = c.req.header('Cf-Access-Authenticated-User-Email');
    if (!email || !c.env.ALLOWED_EMAIL || email.toLowerCase() !== c.env.ALLOWED_EMAIL.toLowerCase()) {
      return c.json({ error: 'unauthorized' }, 401);
    }
  }
  await next();
});

app.get('/api/health', (c) => c.json({ ok: true }));

// ---------- row mapping ----------
type Row = Record<string, unknown>;
const mapAccount = (r: Row): Account => ({
  id: String(r.id), name: String(r.name), displayOrder: Number(r.display_order),
  baseDate: String(r.base_date), baseBalanceYen: Number(r.base_balance_yen),
  minimumBalanceYen: Number(r.minimum_balance_yen), isActive: Number(r.is_active) === 1,
});
const mapTx = (r: Row): Transaction => ({
  id: String(r.id), kind: r.kind as Transaction['kind'],
  scheduledDate: String(r.scheduled_date), nominalDate: (r.nominal_date as string) ?? undefined,
  accountId: (r.account_id as string) ?? undefined,
  fromAccountId: (r.from_account_id as string) ?? undefined,
  toAccountId: (r.to_account_id as string) ?? undefined,
  amountYen: Number(r.amount_yen), name: String(r.name),
  categoryId: (r.category_id as string) ?? undefined,
  note: (r.note as string) ?? undefined,
  status: r.status as Transaction['status'],
  recurrenceRuleId: (r.recurrence_rule_id as string) ?? undefined,
  occurrenceIndex: r.occurrence_index == null ? undefined : Number(r.occurrence_index),
  isOverridden: Number(r.is_overridden) === 1,
  source: (r.source as string) ?? undefined,
});
async function loadAccounts(env: Env): Promise<Account[]> {
  return (await all(env.DB, 'SELECT * FROM accounts ORDER BY display_order')).map(mapAccount);
}
async function loadTransactions(env: Env): Promise<Transaction[]> {
  return (await all(env.DB, 'SELECT * FROM transactions WHERE deleted_at IS NULL ORDER BY scheduled_date')).map(mapTx);
}
const today = (): string => new Date().toISOString().slice(0, 10);

// ---------- accounts / categories ----------
app.get('/api/accounts', async (c) => c.json(await loadAccounts(c.env)));
app.post('/api/accounts', async (c) => {
  const b = await c.req.json<Row>();
  const dup = await first(c.env.DB, 'SELECT id FROM accounts WHERE name=? AND is_active=1', String(b.name ?? '').trim());
  if (dup) {
    return c.json({ error: 'duplicate_account', existingId: String(dup.id),
      message: `「${b.name}」は登録済みです。同じ口座のため、更新対象外として登録しませんでした。初期残高を直す場合は口座管理で編集してください。` }, 409);
  }
  const id = newId();
  await run(c.env.DB,
    `INSERT INTO accounts (id,name,display_order,base_date,base_balance_yen,minimum_balance_yen,note)
     VALUES (?,?,?,?,?,?,?)`,
    id, b.name, b.displayOrder ?? 0, b.baseDate, b.baseBalanceYen ?? 0, b.minimumBalanceYen ?? 0, b.note ?? null);
  return c.json({ id }, 201);
});
app.put('/api/accounts/:id', async (c) => {
  const b = await c.req.json<Row>();
  await run(c.env.DB,
    `UPDATE accounts SET name=?,display_order=?,base_date=?,base_balance_yen=?,minimum_balance_yen=?,
     is_active=?,note=?,version=version+1,updated_at=datetime('now') WHERE id=?`,
    b.name, b.displayOrder ?? 0, b.baseDate, b.baseBalanceYen ?? 0, b.minimumBalanceYen ?? 0,
    b.isActive === false ? 0 : 1, b.note ?? null, c.req.param('id'));
  return c.json({ ok: true });
});
app.get('/api/categories', async (c) => c.json(await all(c.env.DB, 'SELECT * FROM categories ORDER BY display_order')));
app.post('/api/categories', async (c) => {
  const b = await c.req.json<Row>();
  const id = newId();
  await run(c.env.DB, 'INSERT INTO categories (id,name,kind,display_order) VALUES (?,?,?,?)',
    id, b.name, b.kind, b.displayOrder ?? 0);
  return c.json({ id }, 201);
});

// ---------- transactions ----------
app.get('/api/transactions', async (c) => {
  const from = c.req.query('from') ?? '0000-01-01';
  const to = c.req.query('to') ?? '9999-12-31';
  const rows = await all(c.env.DB,
    'SELECT * FROM transactions WHERE deleted_at IS NULL AND scheduled_date BETWEEN ? AND ? ORDER BY scheduled_date', from, to);
  return c.json(rows.map(mapTx));
});
async function insertTx(env: Env, t: Transaction): Promise<void> {
  await run(env.DB,
    `INSERT INTO transactions (id,kind,scheduled_date,nominal_date,account_id,from_account_id,to_account_id,
      amount_yen,name,category_id,note,status,recurrence_rule_id,occurrence_index,is_overridden,source)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    t.id, t.kind, t.scheduledDate, t.nominalDate ?? t.scheduledDate, t.accountId ?? null,
    t.fromAccountId ?? null, t.toAccountId ?? null, t.amountYen, t.name, t.categoryId ?? null,
    t.note ?? null, t.status, t.recurrenceRuleId ?? null, t.occurrenceIndex ?? null,
    t.isOverridden ? 1 : 0, t.source ?? 'manual');
}
app.post('/api/transactions', async (c) => {
  const b = await c.req.json<Transaction>();
  const t: Transaction = { ...b, id: newId(), status: b.status ?? 'forecast' };
  await insertTx(c.env, t);
  return c.json(t, 201);
});
app.put('/api/transactions/:id', async (c) => {
  const b = await c.req.json<Transaction>();
  // Editing a materialized recurrence row marks it as an individual override
  // (unless the caller explicitly says otherwise), protecting it from regeneration.
  const existing = await first(c.env.DB, 'SELECT * FROM transactions WHERE id=?', c.req.param('id'));
  if (!existing) return c.json({ error: 'not found' }, 404);
  const overridden = b.isOverridden ?? (existing.recurrence_rule_id ? true : Number(existing.is_overridden) === 1);
  await run(c.env.DB,
    `UPDATE transactions SET kind=?,scheduled_date=?,account_id=?,from_account_id=?,to_account_id=?,
     amount_yen=?,name=?,category_id=?,note=?,status=?,is_overridden=?,version=version+1,
     updated_at=datetime('now') WHERE id=?`,
    b.kind, b.scheduledDate, b.accountId ?? null, b.fromAccountId ?? null, b.toAccountId ?? null,
    b.amountYen, b.name, b.categoryId ?? null, b.note ?? null, b.status ?? 'forecast',
    overridden ? 1 : 0, c.req.param('id'));
  return c.json({ ok: true });
});
app.delete('/api/transactions/:id', async (c) => {
  await run(c.env.DB, "UPDATE transactions SET deleted_at=datetime('now') WHERE id=?", c.req.param('id'));
  return c.json({ ok: true });
});

// ---------- recurrence rules ----------
async function loadRule(env: Env, id: string): Promise<RecurrenceRule | null> {
  const r = await first(env.DB, 'SELECT * FROM recurrence_rules WHERE id=?', id);
  if (!r) return null;
  const amounts = await all(env.DB,
    'SELECT effective_from, amount_yen FROM recurrence_rule_amounts WHERE rule_id=? ORDER BY effective_from', id);
  return {
    id: String(r.id), name: String(r.name), kind: r.kind as RecurrenceRule['kind'],
    accountId: (r.account_id as string) ?? undefined,
    fromAccountId: (r.from_account_id as string) ?? undefined,
    toAccountId: (r.to_account_id as string) ?? undefined,
    categoryId: (r.category_id as string) ?? undefined,
    intervalMonths: Number(r.interval_months), dayOfMonth: Number(r.day_of_month),
    isMonthEnd: Number(r.is_month_end) === 1,
    startDate: String(r.start_date), endDate: (r.end_date as string) ?? undefined,
    maxOccurrences: r.max_occurrences == null ? undefined : Number(r.max_occurrences),
    businessDayAdjustment: r.business_day_adjustment as RecurrenceRule['businessDayAdjustment'],
    defaultStatus: r.default_status as RecurrenceRule['defaultStatus'],
    isActive: Number(r.is_active) === 1,
    amounts: amounts.map((a) => ({ effectiveFrom: String(a.effective_from), amountYen: Number(a.amount_yen) })),
  };
}
app.get('/api/recurrence-rules', async (c) => {
  const rows = await all(c.env.DB, 'SELECT id FROM recurrence_rules ORDER BY created_at');
  const rules = [];
  for (const r of rows) rules.push(await loadRule(c.env, String(r.id)));
  return c.json(rules);
});
app.post('/api/recurrence-rules', async (c) => {
  const b = await c.req.json<RecurrenceRule>();
  // Prevent registering the exact same rule twice: an identical rule would
  // double every generated occurrence.
  const existingIds = await all(c.env.DB, 'SELECT id FROM recurrence_rules WHERE is_active=1');
  for (const r of existingIds) {
    const existing = await loadRule(c.env, String(r.id));
    if (existing && isSameRecurrenceRule(existing, b)) {
      return c.json({
        error: 'duplicate_rule', existingId: existing.id,
        message: `「${existing.name}」は登録済みです。同じデータのため、更新対象外として登録しませんでした。`,
      }, 409);
    }
  }
  const id = newId();
  await run(c.env.DB,
    `INSERT INTO recurrence_rules (id,name,kind,account_id,from_account_id,to_account_id,category_id,
      interval_months,day_of_month,is_month_end,start_date,end_date,max_occurrences,
      business_day_adjustment,default_status,is_active) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, b.name, b.kind, b.accountId ?? null, b.fromAccountId ?? null, b.toAccountId ?? null,
    b.categoryId ?? null, b.intervalMonths ?? 1, b.dayOfMonth ?? 1, b.isMonthEnd ? 1 : 0,
    b.startDate, b.endDate ?? null, b.maxOccurrences ?? null,
    b.businessDayAdjustment ?? 'none', b.defaultStatus ?? 'forecast', b.isActive === false ? 0 : 1);
  for (const a of b.amounts ?? []) {
    await run(c.env.DB, 'INSERT INTO recurrence_rule_amounts (id,rule_id,effective_from,amount_yen) VALUES (?,?,?,?)',
      newId(), id, a.effectiveFrom, a.amountYen);
  }
  return c.json({ id }, 201);
});

/** Materialize occurrences up to the horizon; protected rows are kept as-is. */
async function generateForRule(
  env: Env, ruleId: string, horizonMonths = 36, fromDate?: string,
): Promise<{ created: number; protected: number }> {
  const rule = await loadRule(env, ruleId);
  if (!rule) return { created: 0, protected: 0 };
  const horizon = addMonths(today(), horizonMonths);
  const occurrences = generateOccurrences(rule, horizon, new BusinessCalendar());
  const existing = (await all(env.DB,
    'SELECT * FROM transactions WHERE recurrence_rule_id=? AND deleted_at IS NULL', ruleId)).map(mapTx);
  // With fromDate, only rows whose nominal date is on/after it are recreated;
  // earlier rows (even future ones) are left completely untouched.
  const { recreate, protect } = planRegeneration(existing, today(), fromDate);
  const protectedIndexes = new Set(protect.map((t) => t.occurrenceIndex));
  const statements = recreate.map((t) =>
    env.DB.prepare("UPDATE transactions SET deleted_at=datetime('now') WHERE id=?").bind(t.id));
  let created = 0;
  for (const occ of occurrences) {
    if (fromDate && occ.nominalDate < fromDate) continue;
    if (protectedIndexes.has(occ.occurrenceIndex)) continue;
    const t = occurrenceToTransaction(rule, occ, newId());
    statements.push(env.DB.prepare(
      `INSERT INTO transactions (id,kind,scheduled_date,nominal_date,account_id,from_account_id,to_account_id,
        amount_yen,name,category_id,status,recurrence_rule_id,occurrence_index,is_overridden,source)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,'recurrence')`,
    ).bind(t.id, t.kind, t.scheduledDate, t.nominalDate, t.accountId ?? null, t.fromAccountId ?? null,
      t.toAccountId ?? null, t.amountYen, t.name, t.categoryId ?? null, t.status, rule.id, occ.occurrenceIndex));
    created++;
  }
  if (statements.length) await env.DB.batch(statements);
  return { created, protected: protect.length };
}
app.post('/api/recurrence-rules/:id/generate', async (c) => {
  const b: { horizonMonths?: number } = await c.req.json().catch(() => ({}));
  return c.json(await generateForRule(c.env, c.req.param('id'), b.horizonMonths ?? 36));
});

// Amount revision: overwrite already-materialized future rows from a date
// (e.g. salary re-evaluation, mortgage rate change). Past / actual /
// confirmed / individually overridden rows are never changed.
function parseAmountRevision(b: { effectiveFrom?: unknown; amountYen?: unknown }):
  { effectiveFrom: string; amountYen: number } | null {
  const effectiveFrom = typeof b.effectiveFrom === 'string' ? b.effectiveFrom : '';
  const amountYen = Number(b.amountYen);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) return null;
  if (!Number.isInteger(amountYen) || amountYen < 1) return null;
  return { effectiveFrom, amountYen };
}
app.post('/api/recurrence-rules/:id/amounts/preview', async (c) => {
  const parsed = parseAmountRevision(await c.req.json().catch(() => ({})));
  if (!parsed) return c.json({ error: 'effectiveFrom (YYYY-MM-DD) and positive integer amountYen are required' }, 400);
  const rule = await loadRule(c.env, c.req.param('id'));
  if (!rule) return c.json({ error: 'rule not found' }, 404);
  const existing = (await all(c.env.DB,
    'SELECT * FROM transactions WHERE recurrence_rule_id=? AND deleted_at IS NULL', rule.id)).map(mapTx);
  return c.json(previewAmountRevision(rule, existing, parsed.effectiveFrom, parsed.amountYen, today()));
});
app.post('/api/recurrence-rules/:id/amounts', async (c) => {
  const parsed = parseAmountRevision(await c.req.json().catch(() => ({})));
  if (!parsed) return c.json({ error: 'effectiveFrom (YYYY-MM-DD) and positive integer amountYen are required' }, 400);
  const rule = await loadRule(c.env, c.req.param('id'));
  if (!rule) return c.json({ error: 'rule not found' }, 404);
  const existing = (await all(c.env.DB,
    'SELECT * FROM transactions WHERE recurrence_rule_id=? AND deleted_at IS NULL', rule.id)).map(mapTx);
  const preview = previewAmountRevision(rule, existing, parsed.effectiveFrom, parsed.amountYen, today());
  await run(c.env.DB,
    `INSERT INTO recurrence_rule_amounts (id,rule_id,effective_from,amount_yen) VALUES (?,?,?,?)
     ON CONFLICT (rule_id, effective_from) DO UPDATE SET amount_yen=excluded.amount_yen`,
    newId(), rule.id, parsed.effectiveFrom, parsed.amountYen);
  const generated = await generateForRule(c.env, rule.id, 36, parsed.effectiveFrom);
  return c.json({ ...preview, created: generated.created });
});

// Termination: delete already-materialized future rows from a date (e.g.
// mortgage paid off in full). Past / actual / confirmed / individually
// overridden rows are never deleted. The rule itself is kept as history
// (is_active unchanged); end_date is set to the day before fromDate so
// generateOccurrences stops there and neither the daily cron top-up nor a
// later regeneration can resurrect the deleted rows.
function parseTermination(b: { fromDate?: unknown }): { fromDate: string } | null {
  const fromDate = typeof b.fromDate === 'string' ? b.fromDate : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate)) return null;
  // Reject impossible dates such as 2027-02-30 (addDays round-trips them).
  if (addDays(fromDate, 0) !== fromDate) return null;
  return { fromDate };
}
app.post('/api/recurrence-rules/:id/terminate/preview', async (c) => {
  const parsed = parseTermination(await c.req.json().catch(() => ({})));
  if (!parsed) return c.json({ error: 'fromDate (YYYY-MM-DD) is required' }, 400);
  const rule = await loadRule(c.env, c.req.param('id'));
  if (!rule) return c.json({ error: 'rule not found' }, 404);
  const existing = (await all(c.env.DB,
    'SELECT * FROM transactions WHERE recurrence_rule_id=? AND deleted_at IS NULL', rule.id)).map(mapTx);
  return c.json(previewTermination(rule.id, existing, parsed.fromDate, today()));
});
app.post('/api/recurrence-rules/:id/terminate', async (c) => {
  const parsed = parseTermination(await c.req.json().catch(() => ({})));
  if (!parsed) return c.json({ error: 'fromDate (YYYY-MM-DD) is required' }, 400);
  const rule = await loadRule(c.env, c.req.param('id'));
  if (!rule) return c.json({ error: 'rule not found' }, 404);
  const existing = (await all(c.env.DB,
    'SELECT * FROM transactions WHERE recurrence_rule_id=? AND deleted_at IS NULL', rule.id)).map(mapTx);
  const preview = previewTermination(rule.id, existing, parsed.fromDate, today());
  // Never move an existing end_date later: that could let regeneration
  // recreate rows a previous termination already removed.
  const endDate = rule.endDate && rule.endDate < preview.endDate ? rule.endDate : preview.endDate;
  const statements = preview.targets.map((t) =>
    c.env.DB.prepare("UPDATE transactions SET deleted_at=datetime('now'), updated_at=datetime('now') WHERE id=?").bind(t.transactionId));
  statements.push(c.env.DB.prepare(
    "UPDATE recurrence_rules SET end_date=?, updated_at=datetime('now') WHERE id=?").bind(endDate, rule.id));
  await c.env.DB.batch(statements);
  return c.json({ ...preview, endDate, deletedCount: preview.deleteCount });
});

// ---------- cards ----------
app.get('/api/cards', async (c) => c.json(await all(c.env.DB, 'SELECT * FROM cards WHERE is_active=1')));
app.post('/api/cards', async (c) => {
  const b = await c.req.json<Row>();
  const id = newId();
  await run(c.env.DB,
    `INSERT INTO cards (id,name,payment_account_id,closing_day,payment_day,payment_month_offset,
      business_day_adjustment,default_planned_yen) VALUES (?,?,?,?,?,?,?,?)`,
    id, b.name, b.paymentAccountId, b.closingDay, b.paymentDay, b.paymentMonthOffset ?? 1,
    b.businessDayAdjustment ?? 'next', b.defaultPlannedYen ?? 0);
  return c.json({ id }, 201);
});
app.get('/api/card-cycles', async (c) => {
  const cardId = c.req.query('cardId');
  const rows = cardId
    ? await all(c.env.DB, 'SELECT * FROM card_billing_cycles WHERE card_id=? ORDER BY payment_date', cardId)
    : await all(c.env.DB, 'SELECT * FROM card_billing_cycles ORDER BY payment_date');
  const out = [];
  for (const r of rows) {
    const items = await loadUsage(c.env, String(r.id));
    out.push({ ...r, summary: summarizeCycle(Number(r.planned_yen), items) });
  }
  return c.json(out);
});
app.post('/api/card-cycles', async (c) => {
  const b = await c.req.json<Row>();
  const id = newId();
  await run(c.env.DB,
    `INSERT INTO card_billing_cycles (id,card_id,period_start,period_end,payment_date,planned_yen,status)
     VALUES (?,?,?,?,?,?,?)`,
    id, b.cardId, b.periodStart, b.periodEnd, b.paymentDate, b.plannedYen ?? 0, b.status ?? 'open');
  await syncCyclePayment(c.env, id);
  return c.json({ id }, 201);
});
async function loadUsage(env: Env, cycleId: string): Promise<CardUsageItem[]> {
  const rows = await all(env.DB,
    'SELECT * FROM card_usage_items WHERE cycle_id=? AND deleted_at IS NULL ORDER BY used_date', cycleId);
  return rows.map((r) => ({
    id: String(r.id), cycleId, usedDate: String(r.used_date), merchant: String(r.merchant),
    amountYen: Number(r.amount_yen), categoryId: (r.category_id as string) ?? undefined,
    note: (r.note as string) ?? undefined, source: r.source as CardUsageItem['source'],
  }));
}
app.get('/api/card-usage', async (c) => c.json(await loadUsage(c.env, c.req.query('cycleId') ?? '')));

/** Keep the payment transaction in sync with max(planned, recorded). */
async function syncCyclePayment(env: Env, cycleId: string): Promise<void> {
  const cycle = await first(env.DB, 'SELECT * FROM card_billing_cycles WHERE id=?', cycleId);
  if (!cycle) return;
  const card = await first(env.DB, 'SELECT * FROM cards WHERE id=?', cycle.card_id);
  if (!card) return;
  const items = await loadUsage(env, cycleId);
  const summary = summarizeCycle(Number(cycle.planned_yen), items);
  const amount = cycle.confirmed_yen != null ? Number(cycle.confirmed_yen) : summary.paymentForecastYen;
  const status = cycle.status === 'confirmed' || cycle.status === 'paid' ? 'confirmed' : 'forecast';
  if (cycle.payment_transaction_id) {
    await run(env.DB,
      "UPDATE transactions SET amount_yen=?,scheduled_date=?,status=?,updated_at=datetime('now') WHERE id=?",
      amount, cycle.payment_date, status, cycle.payment_transaction_id);
  } else if (amount > 0) {
    const txId = newId();
    await insertTx(env, {
      id: txId, kind: 'expense', scheduledDate: String(cycle.payment_date),
      accountId: String(card.payment_account_id), amountYen: amount,
      name: `${card.name} 支払い`, status: status as Transaction['status'], source: 'card_cycle',
    });
    await run(env.DB, 'UPDATE card_billing_cycles SET payment_transaction_id=? WHERE id=?', txId, cycleId);
  }
}
app.post('/api/card-usage', async (c) => {
  const b = await c.req.json<CardUsageItem & { cardId: string }>();
  const id = newId();
  await run(c.env.DB,
    `INSERT INTO card_usage_items (id,cycle_id,used_date,merchant,amount_yen,category_id,note,source,dedupe_key)
     VALUES (?,?,?,?,?,?,?,?,?)`,
    id, b.cycleId, b.usedDate, b.merchant, b.amountYen, b.categoryId ?? null, b.note ?? null,
    b.source ?? 'manual', usageDedupeKey(b.cardId, b));
  await syncCyclePayment(c.env, b.cycleId);
  return c.json({ id }, 201);
});
app.post('/api/card-usage/bulk-preview', async (c) => {
  const b = await c.req.json<{ cardId: string; cycleId: string; items: CardUsageItem[] }>();
  const existing = await loadUsage(c.env, b.cycleId);
  return c.json(previewBulkImport(b.cardId, b.items, existing));
});
app.post('/api/card-usage/bulk-import', async (c) => {
  const b = await c.req.json<{ cardId: string; cycleId: string; items: CardUsageItem[] }>();
  const existing = await loadUsage(c.env, b.cycleId);
  const preview = previewBulkImport(b.cardId, b.items, existing);
  const statements = preview.accepted.map((item) => c.env.DB.prepare(
    `INSERT INTO card_usage_items (id,cycle_id,used_date,merchant,amount_yen,category_id,note,source,dedupe_key)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).bind(newId(), b.cycleId, item.usedDate, item.merchant, item.amountYen, item.categoryId ?? null,
    item.note ?? null, item.source ?? 'muse_browser', usageDedupeKey(b.cardId, item)));
  if (statements.length) await c.env.DB.batch(statements);
  await syncCyclePayment(c.env, b.cycleId);
  return c.json({ imported: preview.accepted.length, skippedDuplicates: preview.duplicates.length });
});

// ---------- notifications ----------
app.get('/api/notifications', async (c) =>
  c.json(await all(c.env.DB, 'SELECT * FROM notifications ORDER BY created_at DESC LIMIT 100')));
app.put('/api/notifications/:id/read', async (c) => {
  await run(c.env.DB, "UPDATE notifications SET is_read=1, read_at=datetime('now') WHERE id=?", c.req.param('id'));
  return c.json({ ok: true });
});
app.post('/api/notifications/read-all', async (c) => {
  await run(c.env.DB, "UPDATE notifications SET is_read=1, read_at=datetime('now') WHERE is_read=0");
  return c.json({ ok: true });
});

// ---------- reference items / reserve fund / balance checks / holidays ----------
app.get('/api/reference-items', async (c) =>
  c.json(await all(c.env.DB, 'SELECT * FROM reference_items ORDER BY expected_date')));
app.post('/api/reference-items', async (c) => {
  const b = await c.req.json<Row>();
  const id = newId();
  await run(c.env.DB,
    'INSERT INTO reference_items (id,kind,title,expected_date,amount_yen,note) VALUES (?,?,?,?,?,?)',
    id, b.kind ?? 'memo', b.title, b.expectedDate ?? null, b.amountYen ?? null, b.note ?? null);
  return c.json({ id }, 201);
});
app.post('/api/reference-items/:id/convert', async (c) => {
  const item = await first(c.env.DB, 'SELECT * FROM reference_items WHERE id=?', c.req.param('id'));
  if (!item) return c.json({ error: 'not found' }, 404);
  if (item.converted_transaction_id || item.converted_rule_id) {
    return c.json({ error: 'already converted' }, 409);
  }
  const b = await c.req.json<{ accountId: string; kind: 'income' | 'expense'; scheduledDate?: string; amountYen?: number }>();
  const txId = newId();
  await insertTx(c.env, {
    id: txId, kind: b.kind, accountId: b.accountId,
    scheduledDate: b.scheduledDate ?? String(item.expected_date ?? today()),
    amountYen: b.amountYen ?? Number(item.amount_yen ?? 0),
    name: String(item.title), status: 'estimate', source: 'reference_conversion',
  });
  await run(c.env.DB, 'UPDATE reference_items SET converted_transaction_id=? WHERE id=?', txId, item.id);
  return c.json({ transactionId: txId });
});
app.get('/api/reserve-fund', async (c) => {
  const entries = await all(c.env.DB, 'SELECT * FROM reserve_fund_entries ORDER BY entry_date');
  const total = entries.reduce((s, e) => s + Number(e.amount_yen), 0);
  return c.json({ entries, totalYen: total });
});
app.post('/api/reserve-fund', async (c) => {
  const b = await c.req.json<Row>();
  const id = newId();
  await run(c.env.DB, 'INSERT INTO reserve_fund_entries (id,entry_date,amount_yen,note) VALUES (?,?,?,?)',
    id, b.entryDate, b.amountYen, b.note ?? null);
  return c.json({ id }, 201);
});
app.get('/api/balance-checks', async (c) =>
  c.json(await all(c.env.DB, 'SELECT * FROM balance_checks ORDER BY checked_date DESC')));
app.post('/api/balance-checks', async (c) => {
  const b = await c.req.json<{ accountId: string; checkedDate: string; actualBalanceYen: number; applyAdjustment?: boolean }>();
  const accounts = await loadAccounts(c.env);
  const account = accounts.find((a) => a.id === b.accountId);
  if (!account) return c.json({ error: 'account not found' }, 404);
  const txs = await loadTransactions(c.env);
  const calculated = balanceOn(account, txs, b.checkedDate);
  const difference = b.actualBalanceYen - calculated;
  let adjustmentId: string | null = null;
  if (b.applyAdjustment && difference !== 0) {
    adjustmentId = newId();
    await insertTx(c.env, {
      id: adjustmentId, kind: 'adjustment', accountId: b.accountId, scheduledDate: b.checkedDate,
      amountYen: difference, name: '残高調整', status: 'actual', source: 'balance_check',
    });
  }
  const id = newId();
  await run(c.env.DB,
    `INSERT INTO balance_checks (id,account_id,checked_date,actual_balance_yen,calculated_balance_yen,
      difference_yen,adjustment_transaction_id) VALUES (?,?,?,?,?,?,?)`,
    id, b.accountId, b.checkedDate, b.actualBalanceYen, calculated, difference, adjustmentId);
  return c.json({ id, calculatedBalanceYen: calculated, differenceYen: difference }, 201);
});
app.get('/api/holidays', (c) => {
  const year = Number(c.req.query('year') ?? new Date().getFullYear());
  return c.json({ year, dates: [...holidaySetForYear(year)].sort() });
});
app.get('/api/holiday-rules', async (c) => c.json(await all(c.env.DB, 'SELECT * FROM holiday_rules')));
app.post('/api/holiday-rules', async (c) => {
  const b = await c.req.json<Row>();
  const id = newId();
  await run(c.env.DB,
    `INSERT INTO holiday_rules (id,name,rule_type,month,day,weekday,nth,specific_date,valid_from_year,valid_to_year)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
    id, b.name, b.ruleType, b.month ?? null, b.day ?? null, b.weekday ?? null, b.nth ?? null,
    b.specificDate ?? null, b.validFromYear ?? null, b.validToYear ?? null);
  return c.json({ id }, 201);
});
app.post('/api/holiday-exceptions', async (c) => {
  const b = await c.req.json<Row>();
  const id = newId();
  await run(c.env.DB, 'INSERT INTO holiday_exceptions (id,date,exception_type,name,note) VALUES (?,?,?,?,?)',
    id, b.date, b.exceptionType, b.name ?? null, b.note ?? null);
  return c.json({ id }, 201);
});

// ---------- dashboard ----------
app.get('/api/dashboard', async (c) => {
  const accounts = await loadAccounts(c.env);
  const txs = await loadTransactions(c.env);
  const horizon = addMonths(today(), 36);
  const shortages = accounts.map((a) => findShortage(a, txs, horizon)).filter(Boolean);
  const monthly = monthlySummaries(accounts, txs, today().slice(0, 7), 36);
  const upcoming = txs.filter((t) => t.scheduledDate >= today()).slice(0, 10);
  const unread = await first(c.env.DB, 'SELECT COUNT(*) AS n FROM notifications WHERE is_read=0');
  const reserve = await first(c.env.DB, 'SELECT COALESCE(SUM(amount_yen),0) AS total FROM reserve_fund_entries');
  return c.json({
    accounts: accounts.map((a) => ({ ...a, currentBalanceYen: balanceOn(a, txs, today()) })),
    shortages, monthly, upcoming,
    unreadNotifications: Number(unread?.n ?? 0),
    reserveFundTotalYen: Number(reserve?.total ?? 0),
  });
});

// SPA fallback (when deployed with [assets]).
app.all('*', async (c) => {
  if (c.env.ASSETS) return c.env.ASSETS.fetch(c.req.raw);
  return c.text('cashflow-app API. Run the Vite dev server for the UI.', 404);
});

/** Daily cron: top up materialized rows and notify only on new/worse shortages. */
async function scheduled(env: Env): Promise<void> {
  const rules = await all(env.DB, 'SELECT id FROM recurrence_rules WHERE is_active=1');
  for (const r of rules) await generateForRule(env, String(r.id), 36);
  const accounts = await loadAccounts(env);
  const txs = await loadTransactions(env);
  const horizon = addMonths(today(), 36);
  for (const account of accounts) {
    const shortage = findShortage(account, txs, horizon);
    const state = await first(env.DB, 'SELECT * FROM notification_states WHERE account_id=?', account.id);
    if (shortage) {
      const isNewOrWorse = !state || state.resolved_at
        || shortage.firstBelowDate < String(state.first_below_date)
        || shortage.shortageYen > Number(state.shortage_yen ?? 0);
      if (isNewOrWorse) {
        await run(env.DB,
          `INSERT INTO notifications (id,kind,title,body,account_id,first_below_date,shortage_yen)
           VALUES (?,?,?,?,?,?,?)`,
          newId(), 'shortage', '最低残高を下回る見込み',
          `${shortage.firstBelowDate} に ${account.name} が最低残高を下回る見込みです。不足額は約${shortage.shortageYen.toLocaleString()}円です。`,
          account.id, shortage.firstBelowDate, shortage.shortageYen);
        await run(env.DB,
          `INSERT INTO notification_states (account_id,first_below_date,shortage_yen,notified_at,resolved_at)
           VALUES (?,?,?,datetime('now'),NULL)
           ON CONFLICT(account_id) DO UPDATE SET first_below_date=excluded.first_below_date,
             shortage_yen=excluded.shortage_yen, notified_at=datetime('now'), resolved_at=NULL`,
          account.id, shortage.firstBelowDate, shortage.shortageYen);
      }
    } else if (state && !state.resolved_at) {
      await run(env.DB,
        "UPDATE notification_states SET resolved_at=datetime('now') WHERE account_id=?", account.id);
    }
  }
}

export default {
  fetch: app.fetch,
  scheduled: (_event: unknown, env: Env) => scheduled(env),
};
