import { Hono } from 'hono';
import { all, first, newId, run, type Env } from './db';
import { accessConfigFromEnv, extractAccessToken, verifyAccessJwtDetailed } from './access';
import {
  BusinessCalendar, JAPAN_HOLIDAY_RULES, addDays, addMonths, amountForDate, balanceOn,
  cycleDatesFor, findShortage, holidayListForYear, validateHolidayException,
  validateHolidayRule,
  generateOccurrences, isCardTerminated, isSameRecurrenceRule, lastDayOfMonth, merchantMatchesRule, monthlySummaries,
  occurrenceToTransaction, paymentNominalDateFor, planRegeneration, plannedYenForCycle,
  previewAmountRevision, previewBulkImport, previewTermination, summarizeCycle, taxChargesForPeriod,
  taxKindDef, todayTokyo, usageDedupeKey,
  type Account, type Card, type CardBillingCycle, type CardUsageItem, type HolidayException,
  type HolidayRule, type RecurrenceRule, type RecurringCardCharge, type TaxKind,
  type TaxPayment, type TaxSetting, type Transaction,
} from '../src/shared';

const app = new Hono<{ Bindings: Env }>();

/**
 * Auth: in production every /api/* request must carry a valid Cloudflare
 * Access JWT (`Cf-Access-Jwt-Assertion` header or `CF_Authorization`
 * cookie). The signature, issuer, audience, expiry and email claim are
 * verified (see worker/access.ts); the plain
 * `Cf-Access-Authenticated-User-Email` header is never trusted on its own,
 * because it can be forged on routes that bypass Access (e.g. workers.dev).
 * If ACCESS_TEAM_DOMAIN / ACCESS_AUD / ALLOWED_EMAIL are unset or still
 * placeholders, production fails closed with 401 for all API requests.
 * Local development (ENVIRONMENT != "production") bypasses the check so
 * `wrangler dev` / Vite proxy works without Access.
 * NEVER deploy with ENVIRONMENT != "production".
 */
app.use('/api/*', async (c, next) => {
  if (c.env.ENVIRONMENT === 'production') {
    const config = accessConfigFromEnv(c.env);
    const token = extractAccessToken(
      c.req.header('Cf-Access-Jwt-Assertion'),
      c.req.header('Cookie'),
    );
    const reason = !config
      ? 'config_missing'
      : !token
        ? 'token_missing'
        : await verifyAccessJwtDetailed(token, config);
    if (reason) {
      // Reason names the failing check only (no configured/claimed values),
      // so a misconfigured deployment can be diagnosed from the response.
      return c.json({ error: 'unauthorized', reason }, 401);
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
const today = (): string => todayTokyo();

const mapHolidayRule = (r: Row): HolidayRule => ({
  id: String(r.id), name: String(r.name), ruleType: r.rule_type as HolidayRule['ruleType'],
  month: r.month == null ? undefined : Number(r.month),
  day: r.day == null ? undefined : Number(r.day),
  weekday: r.weekday == null ? undefined : Number(r.weekday),
  nth: r.nth == null ? undefined : Number(r.nth),
  specificDate: (r.specific_date as string) ?? undefined,
  validFromYear: r.valid_from_year == null ? undefined : Number(r.valid_from_year),
  validToYear: r.valid_to_year == null ? undefined : Number(r.valid_to_year),
  isActive: Number(r.is_active) === 1,
});
const mapHolidayException = (r: Row): HolidayException => ({
  id: String(r.id), date: String(r.date),
  exceptionType: r.exception_type as HolidayException['exceptionType'],
  name: (r.name as string) ?? undefined,
});

/**
 * Business calendar including user-registered holiday rules/exceptions.
 * Saving a holiday rule alone must not leave generated rows on the old
 * calendar: every generation path uses this, and the holiday endpoints
 * regenerate future rows after a change.
 */
async function loadCalendar(env: Env): Promise<BusinessCalendar> {
  const ruleRows = await all(env.DB, 'SELECT * FROM holiday_rules WHERE is_active=1');
  const exRows = await all(env.DB, 'SELECT * FROM holiday_exceptions');
  return new BusinessCalendar(
    [...JAPAN_HOLIDAY_RULES, ...ruleRows.map(mapHolidayRule)],
    exRows.map(mapHolidayException),
  );
}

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
  // If this row is a card cycle's payment, the cycle's planned amount is the
  // same value: editing the payment in 日別残高 must show in カード消込 too.
  const cycleRow = await first(c.env.DB,
    'SELECT * FROM card_billing_cycles WHERE payment_transaction_id=?', c.req.param('id'));
  if (cycleRow) {
    const card = await loadCard(c.env, String(cycleRow.card_id));
    const confirmed = b.status === 'confirmed' || b.status === 'actual';
    // planned_yen is the variable part; the edited total minus the
    // recurring part becomes this cycle's variable part.
    let variableYen = b.amountYen;
    if (card) {
      const cycle = mapCycle(cycleRow, card);
      const summary = await cycleSummary(c.env, cycle, card);
      variableYen = Math.max(0, b.amountYen - summary.recurringPlannedYen);
    }
    await run(c.env.DB,
      `UPDATE card_billing_cycles SET planned_yen=?, confirmed_yen=?,
       version=version+1, updated_at=datetime('now') WHERE id=?`,
      variableYen, confirmed ? b.amountYen : null, String(cycleRow.id));
  }
  return c.json({ ok: true });
});
app.delete('/api/transactions/:id', async (c) => {
  await run(c.env.DB,
    "UPDATE transactions SET deleted_at=datetime('now'), is_overridden=1 WHERE id=?", c.req.param('id'));
  return c.json({ ok: true });
});

// ---------- recurrence rules ----------
async function setRuleDefaultStatus(env: Env, id: string, status: string): Promise<void> {
  const cols = await all(env.DB, 'PRAGMA table_info(recurrence_rules)');
  if (cols.some((col) => col.name === 'default_status_v2')) {
    await run(env.DB, 'UPDATE recurrence_rules SET default_status_v2=? WHERE id=?', status, id);
  } else {
    await run(env.DB, 'UPDATE recurrence_rules SET default_status=? WHERE id=?', status, id);
  }
}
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
    cardId: (r.card_id as string) ?? undefined,
    intervalMonths: Number(r.interval_months), dayOfMonth: Number(r.day_of_month),
    isMonthEnd: Number(r.is_month_end) === 1,
    startDate: String(r.start_date), endDate: (r.end_date as string) ?? undefined,
    maxOccurrences: r.max_occurrences == null ? undefined : Number(r.max_occurrences),
    businessDayAdjustment: r.business_day_adjustment as RecurrenceRule['businessDayAdjustment'],
    defaultStatus: (r.default_status_v2 ?? r.default_status) as RecurrenceRule['defaultStatus'],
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
  let card: Card | null = null;
  if (b.cardId) {
    if (b.kind !== 'expense') return c.json({ error: 'card charges must be expense rules' }, 400);
    card = await loadCard(c.env, b.cardId);
    if (!card) return c.json({ error: 'card not found' }, 404);
  }
  const id = newId();
  await run(c.env.DB,
    `INSERT INTO recurrence_rules (id,name,kind,account_id,from_account_id,to_account_id,category_id,card_id,
      interval_months,day_of_month,is_month_end,start_date,end_date,max_occurrences,
      business_day_adjustment,default_status,is_active) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, b.name, b.kind, card ? card.paymentAccountId : (b.accountId ?? null),
    b.fromAccountId ?? null, b.toAccountId ?? null,
    b.categoryId ?? null, b.cardId ?? null, b.intervalMonths ?? 1, b.dayOfMonth ?? 1, b.isMonthEnd ? 1 : 0,
    b.startDate, b.endDate ?? null, b.maxOccurrences ?? null,
    b.businessDayAdjustment ?? 'none',
    b.defaultStatus === 'confirmed' ? 'forecast' : (b.defaultStatus ?? 'forecast'),
    b.isActive === false ? 0 : 1);
  await setRuleDefaultStatus(c.env, id, b.defaultStatus ?? 'forecast');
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
  if (rule.cardId) {
    // Charged to a card: no bank rows. Remove any future rows left from
    // before the rule was switched to card payment, then restack the
    // card's payment forecast.
    const existingRows = (await all(env.DB,
      'SELECT * FROM transactions WHERE recurrence_rule_id=? AND deleted_at IS NULL', ruleId)).map(mapTx);
    const { recreate, protect } = planRegeneration(existingRows, today(), fromDate);
    for (const t of recreate) {
      await run(env.DB, "UPDATE transactions SET deleted_at=datetime('now') WHERE id=?", t.id);
    }
    await syncCardAfterRecurringChange(env, rule.cardId);
    const occ = generateOccurrences(rule, addMonths(today(), horizonMonths), await loadCalendar(env));
    return { created: occ.length, protected: protect.length };
  }
  const horizon = addMonths(today(), horizonMonths);
  const occurrences = generateOccurrences(rule, horizon, await loadCalendar(env));
  const existing = (await all(env.DB,
    'SELECT * FROM transactions WHERE recurrence_rule_id=? AND deleted_at IS NULL', ruleId)).map(mapTx);
  // Rows the user deleted by hand stay deleted: never regenerate that occurrence.
  const deletedIndexes = new Set((await all(env.DB,
    'SELECT occurrence_index FROM transactions WHERE recurrence_rule_id=? AND deleted_at IS NOT NULL AND is_overridden=1',
    ruleId)).map((r) => Number(r.occurrence_index)));
  // With fromDate, only rows whose nominal date is on/after it are recreated;
  // earlier rows (even future ones) are left completely untouched.
  const { recreate, protect } = planRegeneration(existing, today(), fromDate);
  const protectedIndexes = new Set(protect.map((t) => t.occurrenceIndex));
  const statements = recreate.map((t) =>
    env.DB.prepare("UPDATE transactions SET deleted_at=datetime('now') WHERE id=?").bind(t.id));
  let created = 0;
  const linked = await linkedCard(env, rule.id);
  const derivedAmounts = new Map<string, number>();
  if (linked) {
    for (const occ of occurrences) {
      derivedAmounts.set(occ.nominalDate, await paymentForecastForNominal(env, linked, occ.nominalDate));
    }
  }
  for (const occ of occurrences) {
    if (fromDate && occ.nominalDate < fromDate) continue;
    if (protectedIndexes.has(occ.occurrenceIndex) || deletedIndexes.has(occ.occurrenceIndex)) continue;
    const t = occurrenceToTransaction(rule, occ, newId());
    if (linked) {
      // Payment rows are derived: variable base + recurring charges of
      // the corresponding billing period (積み上げ方式).
      t.amountYen = derivedAmounts.get(occ.nominalDate) ?? t.amountYen;
    }
    statements.push(env.DB.prepare(
      `INSERT INTO transactions (id,kind,scheduled_date,nominal_date,account_id,from_account_id,to_account_id,
        amount_yen,name,category_id,status,recurrence_rule_id,occurrence_index,is_overridden,source)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,0,'recurrence')`,
    ).bind(t.id, t.kind, t.scheduledDate, t.nominalDate, t.accountId ?? null, t.fromAccountId ?? null,
      t.toAccountId ?? null, t.amountYen, t.name, t.categoryId ?? null, t.status, rule.id, occ.occurrenceIndex));
    created++;
  }
  if (statements.length) await env.DB.batch(statements);
  // If this rule generates a card's payment rows, regeneration replaced them
  // with new ids at the rule amount: relink each open cycle to the new row
  // and restore max(利用予定額, 記録済み). 利用予定額 and the rule amount
  // are the same value kept in two places; the revision / planned-change
  // endpoints keep both in sync (see syncCardPlannedWithRule).
  await syncLinkedCardCycles(env, ruleId);
  return { created, protected: protect.length };
}
app.post('/api/recurrence-rules/:id/generate', async (c) => {
  const b: { horizonMonths?: number } = await c.req.json().catch(() => ({}));
  return c.json(await generateForRule(c.env, c.req.param('id'), b.horizonMonths ?? 36));
});

// Basic-settings edit (name/kind/account/day/adjustment/start/max count).
// Future unprotected rows are regenerated from the new settings; past /
// actual / confirmed / overridden rows are protected, same as amount
// revision. Preview reports how many future rows move date.
function parseRuleUpdate(b: Record<string, unknown>): Partial<RecurrenceRule> | null {
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  const kind = b.kind;
  const dayOfMonth = Number(b.dayOfMonth);
  const startDate = typeof b.startDate === 'string' ? b.startDate : '';
  const adjustment = b.businessDayAdjustment;
  const defaultStatus = b.defaultStatus === 'confirmed' ? 'confirmed' : 'forecast';
  const intervalMonths = b.intervalMonths === 12 ? 12 : 1;
  const maxOccurrences = b.maxOccurrences === null || b.maxOccurrences === undefined || b.maxOccurrences === ''
    ? undefined : Number(b.maxOccurrences);
  if (!name) return null;
  if (kind !== 'income' && kind !== 'expense' && kind !== 'transfer') return null;
  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || addDays(startDate, 0) !== startDate) return null;
  if (adjustment !== 'previous' && adjustment !== 'next' && adjustment !== 'none') return null;
  if (maxOccurrences !== undefined && (!Number.isInteger(maxOccurrences) || maxOccurrences < 1)) return null;
  return {
    name, kind, dayOfMonth, isMonthEnd: dayOfMonth === 31, startDate,
    businessDayAdjustment: adjustment, maxOccurrences, defaultStatus, intervalMonths,
    cardId: typeof b.cardId === 'string' && b.cardId ? b.cardId : undefined,
    accountId: typeof b.accountId === 'string' && b.accountId ? b.accountId : undefined,
    fromAccountId: typeof b.fromAccountId === 'string' && b.fromAccountId ? b.fromAccountId : undefined,
    toAccountId: typeof b.toAccountId === 'string' && b.toAccountId ? b.toAccountId : undefined,
  };
}
async function ruleUpdatePreview(env: Env, rule: RecurrenceRule, update: Partial<RecurrenceRule>) {
  const next: RecurrenceRule = { ...rule, ...update };
  const existing = (await all(env.DB,
    'SELECT * FROM transactions WHERE recurrence_rule_id=? AND deleted_at IS NULL', rule.id)).map(mapTx);
  const { recreate, protect } = planRegeneration(existing, today());
  const occurrences = generateOccurrences(next, addMonths(today(), 36), await loadCalendar(env));
  const byIndex = new Map(recreate.map((t) => [t.occurrenceIndex, t]));
  const changes: { occurrenceIndex?: number; oldDate: string; newDate: string }[] = [];
  for (const occ of occurrences) {
    const old = byIndex.get(occ.occurrenceIndex);
    if (old && old.scheduledDate !== occ.scheduledDate) {
      changes.push({ occurrenceIndex: occ.occurrenceIndex, oldDate: old.scheduledDate, newDate: occ.scheduledDate });
    }
  }
  return {
    changedCount: changes.length,
    protectedCount: protect.length,
    recreatedCount: recreate.length,
    changes: changes.slice(0, 5),
  };
}
app.post('/api/recurrence-rules/:id/update-preview', async (c) => {
  const update = parseRuleUpdate(await c.req.json().catch(() => ({})));
  if (!update) return c.json({ error: 'invalid rule fields' }, 400);
  const rule = await loadRule(c.env, c.req.param('id'));
  if (!rule) return c.json({ error: 'rule not found' }, 404);
  return c.json(await ruleUpdatePreview(c.env, rule, update));
});
app.put('/api/recurrence-rules/:id', async (c) => {
  const update = parseRuleUpdate(await c.req.json().catch(() => ({})));
  if (!update) return c.json({ error: 'invalid rule fields' }, 400);
  const rule = await loadRule(c.env, c.req.param('id'));
  if (!rule) return c.json({ error: 'rule not found' }, 404);
  const preview = await ruleUpdatePreview(c.env, rule, update);
  const nextCard = update.cardId ? await loadCard(c.env, update.cardId) : null;
  if (update.cardId && !nextCard) return c.json({ error: 'card not found' }, 404);
  if (nextCard && update.kind !== 'expense') {
    return c.json({ error: 'card charges must be expense rules' }, 400);
  }
  await run(c.env.DB,
    `UPDATE recurrence_rules SET name=?,kind=?,account_id=?,from_account_id=?,to_account_id=?,card_id=?,
      day_of_month=?,is_month_end=?,start_date=?,max_occurrences=?,business_day_adjustment=?,interval_months=?
     WHERE id=?`,
    update.name, update.kind,
    update.kind === 'transfer' ? null
      : nextCard ? nextCard.paymentAccountId : (update.accountId ?? rule.accountId ?? null),
    update.kind === 'transfer' ? (update.fromAccountId ?? rule.fromAccountId ?? null) : null,
    update.kind === 'transfer' ? (update.toAccountId ?? rule.toAccountId ?? null) : null,
    nextCard ? nextCard.id : null,
    update.dayOfMonth, update.isMonthEnd ? 1 : 0, update.startDate,
    update.maxOccurrences ?? null, update.businessDayAdjustment,
    update.intervalMonths ?? rule.intervalMonths, rule.id);
  await setRuleDefaultStatus(c.env, rule.id, update.defaultStatus ?? rule.defaultStatus);
  if ((update.defaultStatus ?? rule.defaultStatus) === 'forecast' && rule.defaultStatus === 'confirmed') {
    // Downgrading 確定→未確定: rule-generated future rows that were never
    // individually edited follow the rule (individually confirmed rows are
    // overridden and stay confirmed).
    await run(c.env.DB,
      `UPDATE transactions SET status='forecast'
       WHERE recurrence_rule_id=? AND deleted_at IS NULL AND is_overridden=0
         AND status='confirmed' AND nominal_date>=?`, rule.id, today());
  }
  const generated = await generateForRule(c.env, rule.id);
  if (rule.cardId && rule.cardId !== nextCard?.id) {
    await syncCardAfterRecurringChange(c.env, rule.cardId);
  }
  return c.json({ ...preview, created: generated.created });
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

/** Card linked to a rule, if any (one card per rule). */
async function linkedCard(env: Env, ruleId: string): Promise<Card | null> {
  const r = await first(env.DB,
    'SELECT * FROM cards WHERE recurrence_rule_id=? AND is_active=1', ruleId);
  return r ? mapCard(r) : null;
}

/**
 * 利用予定額 and the linked rule amount are one value stored in two places
 * (cards.default_planned_yen / cycle planned_yen and the rule amount
 * history). This propagates a rule amount revision to the card side:
 * default_planned_yen, plus open cycles whose payment nominal date falls in
 * the revised range. If a later amount entry exists, cycles from that entry
 * on keep their amount and the default is left alone.
 */
async function cardSyncForRevision(env: Env, rule: RecurrenceRule, effectiveFrom: string, amountYen: number) {
  const card = await linkedCard(env, rule.id);
  if (!card) return null;
  // The revised amount is the payment total; the card stores the variable
  // part, so subtract that period's recurring charges.
  const period = periodForPaymentNominal(card, effectiveFrom);
  const charges = await recurringChargesForPeriod(env, card, period.periodStart, period.periodEnd);
  const recurringYen = charges.reduce((sum, ch) => sum + ch.forecastYen, 0);
  const variableYen = Math.max(0, amountYen - recurringYen);
  const later = rule.amounts.map((a) => a.effectiveFrom).filter((d) => d > effectiveFrom).sort()[0];
  const rows = await all(env.DB,
    `SELECT * FROM card_billing_cycles WHERE card_id=? AND status IN ('open','closed')`, card.id);
  const cycleIds = rows
    .map((r) => mapCycle(r, card))
    .filter((cy) => cy.paymentNominalDate >= effectiveFrom && (!later || cy.paymentNominalDate < later))
    .map((cy) => cy.id);
  return {
    cardId: card.id, cardName: card.name,
    oldPlannedYen: card.defaultPlannedYen, newPlannedYen: variableYen,
    totalYen: amountYen, recurringYen,
    updatesDefault: !later, updatedCycleCount: cycleIds.length, cycleIds,
  };
}
async function applyCardSync(env: Env, sync: Awaited<ReturnType<typeof cardSyncForRevision>>): Promise<void> {
  if (!sync) return;
  if (sync.updatesDefault) {
    await run(env.DB,
      "UPDATE cards SET default_planned_yen=?,version=version+1,updated_at=datetime('now') WHERE id=?",
      sync.newPlannedYen, sync.cardId);
  }
  for (const cycleId of sync.cycleIds) {
    const row = await first(env.DB, 'SELECT payment_transaction_id FROM card_billing_cycles WHERE id=?', cycleId);
    if (row?.payment_transaction_id) {
      const tx = await first(env.DB,
        'SELECT is_overridden,status FROM transactions WHERE id=?', String(row.payment_transaction_id));
      if (tx && (Number(tx.is_overridden) === 1 || tx.status === 'confirmed' || tx.status === 'actual')) continue;
    }
    await run(env.DB,
      "UPDATE card_billing_cycles SET planned_yen=?,version=version+1,updated_at=datetime('now') WHERE id=?",
      sync.newPlannedYen, cycleId);
  }
  for (const cycleId of sync.cycleIds) await syncCyclePayment(env, cycleId);
}

/** Upsert a rule amount entry (shared by revision and card planned change). */
async function upsertRuleAmount(env: Env, ruleId: string, effectiveFrom: string, amountYen: number): Promise<void> {
  await run(env.DB,
    `INSERT INTO recurrence_rule_amounts (id,rule_id,effective_from,amount_yen) VALUES (?,?,?,?)
     ON CONFLICT (rule_id, effective_from) DO UPDATE SET amount_yen=excluded.amount_yen`,
    newId(), ruleId, effectiveFrom, amountYen);
}

app.post('/api/recurrence-rules/:id/amounts/preview', async (c) => {
  const parsed = parseAmountRevision(await c.req.json().catch(() => ({})));
  if (!parsed) return c.json({ error: 'effectiveFrom (YYYY-MM-DD) and positive integer amountYen are required' }, 400);
  const rule = await loadRule(c.env, c.req.param('id'));
  if (!rule) return c.json({ error: 'rule not found' }, 404);
  const existing = (await all(c.env.DB,
    'SELECT * FROM transactions WHERE recurrence_rule_id=? AND deleted_at IS NULL', rule.id)).map(mapTx);
  const cardSync = await cardSyncForRevision(c.env, rule, parsed.effectiveFrom, parsed.amountYen);
  return c.json({
    ...previewAmountRevision(rule, existing, parsed.effectiveFrom, parsed.amountYen, today()),
    cardSync: cardSync && { ...cardSync, cycleIds: undefined },
  });
});
app.post('/api/recurrence-rules/:id/amounts', async (c) => {
  const parsed = parseAmountRevision(await c.req.json().catch(() => ({})));
  if (!parsed) return c.json({ error: 'effectiveFrom (YYYY-MM-DD) and positive integer amountYen are required' }, 400);
  const rule = await loadRule(c.env, c.req.param('id'));
  if (!rule) return c.json({ error: 'rule not found' }, 404);
  const existing = (await all(c.env.DB,
    'SELECT * FROM transactions WHERE recurrence_rule_id=? AND deleted_at IS NULL', rule.id)).map(mapTx);
  const preview = previewAmountRevision(rule, existing, parsed.effectiveFrom, parsed.amountYen, today());
  const cardSync = await cardSyncForRevision(c.env, rule, parsed.effectiveFrom, parsed.amountYen);
  await upsertRuleAmount(c.env, rule.id, parsed.effectiveFrom, parsed.amountYen);
  const generated = await generateForRule(c.env, rule.id, 36, parsed.effectiveFrom);
  // Payment-rule revision: variable part follows (total - recurring).
  await applyCardSync(c.env, cardSync);
  if (cardSync) await syncCardAfterRecurringChange(c.env, cardSync.cardId);
  return c.json({ ...preview, created: generated.created,
    cardSync: cardSync && { ...cardSync, cycleIds: undefined } });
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
  // Keep the other side consistent: cycles must not keep pointing at the
  // deleted payment rows, and a linked card whose current cycle can no
  // longer be paid (rule ended before its payment date) drops out of
  // GET /api/cards (see isCardCurrent) instead of lingering in the UI.
  for (const t of preview.targets) {
    await run(c.env.DB,
      'UPDATE card_billing_cycles SET payment_transaction_id=NULL WHERE payment_transaction_id=?',
      t.transactionId);
  }
  if (rule.cardId) await syncCardAfterRecurringChange(c.env, rule.cardId);
  return c.json({ ...preview, endDate, deletedCount: preview.deleteCount });
});

// ---------- cards ----------
// Multiple cards, each optionally linked to the recurrence rule that
// generates its payment rows. 積み上げ方式: a cycle's planned total is
// the variable part (cards.default_planned_yen, copied to cycle
// planned_yen) plus recurring charges (expense rules with card_id set,
// e.g. NISA tsumitate) occurring in the billing period. Payment rows are
// derived from that total; actual usage either deducts from the variable
// part or confirms a recurring occurrence (see summarizeCycle).
const mapCard = (r: Row): Card => ({
  id: String(r.id), name: String(r.name), paymentAccountId: String(r.payment_account_id),
  closingDay: Number(r.closing_day), paymentDay: Number(r.payment_day),
  paymentMonthOffset: Number(r.payment_month_offset),
  businessDayAdjustment: r.business_day_adjustment as Card['businessDayAdjustment'],
  defaultPlannedYen: Number(r.default_planned_yen),
  recurrenceRuleId: (r.recurrence_rule_id as string) ?? undefined,
  isActive: Number(r.is_active) === 1,
});
const mapCycle = (r: Row, card: Card): CardBillingCycle => ({
  id: String(r.id), cardId: String(r.card_id),
  periodStart: String(r.period_start), periodEnd: String(r.period_end),
  paymentDate: String(r.payment_date),
  paymentNominalDate: paymentNominalDateFor(card, String(r.period_end)),
  plannedYen: Number(r.planned_yen),
  confirmedYen: r.confirmed_yen == null ? undefined : Number(r.confirmed_yen),
  status: r.status as CardBillingCycle['status'],
  paymentTransactionId: (r.payment_transaction_id as string) ?? undefined,
});
async function loadCard(env: Env, id: string): Promise<Card | null> {
  const r = await first(env.DB, 'SELECT * FROM cards WHERE id=?', id);
  return r ? mapCard(r) : null;
}
async function loadUsage(env: Env, cycleId: string): Promise<CardUsageItem[]> {
  const rows = await all(env.DB,
    'SELECT * FROM card_usage_items WHERE cycle_id=? AND deleted_at IS NULL ORDER BY used_date', cycleId);
  return rows.map((r) => ({
    id: String(r.id), cycleId, usedDate: String(r.used_date), merchant: String(r.merchant),
    amountYen: Number(r.amount_yen), categoryId: (r.category_id as string) ?? undefined,
    note: (r.note as string) ?? undefined, source: r.source as CardUsageItem['source'],
    allocation: r.allocation === 'recurring' ? 'recurring' as const : 'variable' as const,
    recurrenceRuleId: (r.recurrence_rule_id as string) ?? undefined,
    occurrenceDate: (r.occurrence_date as string) ?? undefined,
  }));
}
/** Tax settings and entered installment amounts. */
async function loadTaxes(env: Env): Promise<{ settings: TaxSetting[]; payments: TaxPayment[] }> {
  const settingRows = await all(env.DB, 'SELECT kind, card_id FROM tax_settings');
  const paymentRows = await all(env.DB,
    'SELECT kind, fiscal_year, installment, amount_yen FROM tax_payments ORDER BY kind, fiscal_year, installment');
  return {
    settings: settingRows.map((r) => ({
      kind: String(r.kind) as TaxKind, cardId: (r.card_id as string) ?? undefined,
    })),
    payments: paymentRows.map((r) => ({
      kind: String(r.kind) as TaxKind, fiscalYear: Number(r.fiscal_year),
      installment: Number(r.installment), amountYen: Number(r.amount_yen),
    })),
  };
}

/**
 * Recurring charges occurring in a billing period: card_id rules plus
 * tax installments for this card. Both stack identically (定期分), so
 * カード消込, the payment forecast and the payment rows stay in sync.
 */
async function recurringChargesForPeriod(
  env: Env, card: Card, periodStart: string, periodEnd: string,
): Promise<RecurringCardCharge[]> {
  const rows = await all(env.DB,
    'SELECT id FROM recurrence_rules WHERE card_id=? AND is_active=1 ORDER BY created_at', card.id);
  const charges: RecurringCardCharge[] = [];
  const calendar = await loadCalendar(env);
  for (const r of rows) {
    const rule = await loadRule(env, String(r.id));
    if (!rule) continue;
    for (const occ of generateOccurrences(rule, periodEnd, calendar)) {
      if (occ.nominalDate >= periodStart && occ.nominalDate <= periodEnd) {
        charges.push({ ruleId: rule.id, name: rule.name, date: occ.nominalDate, forecastYen: occ.amountYen });
      }
    }
  }
  const taxes = await loadTaxes(env);
  charges.push(...taxChargesForPeriod(taxes.settings, taxes.payments, card.id, periodStart, periodEnd));
  return charges.sort((a, b) => a.date.localeCompare(b.date));
}
async function cycleSummary(env: Env, cycle: CardBillingCycle, card: Card, usage?: CardUsageItem[]) {
  const items = usage ?? await loadUsage(env, cycle.id);
  const charges = await recurringChargesForPeriod(env, card, cycle.periodStart, cycle.periodEnd);
  return summarizeCycle(cycle.plannedYen, items, charges);
}
/** Billing period whose nominal payment date is `nominal` (approx. by month). */
function periodForPaymentNominal(card: Card, nominal: string) {
  const closingYm = addMonths(`${nominal.slice(0, 7)}-01`, -card.paymentMonthOffset).slice(0, 7);
  const [y, m] = closingYm.split('-').map(Number);
  const periodEnd = `${closingYm}-${String(Math.min(card.closingDay, lastDayOfMonth(y, m))).padStart(2, '0')}`;
  return cycleDatesFor(card, periodEnd);
}
/** Derived payment total for a nominal payment date: variable + recurring. */
async function paymentForecastForNominal(env: Env, card: Card, nominal: string): Promise<number> {
  const period = periodForPaymentNominal(card, nominal);
  const charges = await recurringChargesForPeriod(env, card, period.periodStart, period.periodEnd);
  return card.defaultPlannedYen + charges.reduce((sum, ch) => sum + ch.forecastYen, 0);
}
/** After a recurring charge changes: regenerate payment rows, resync cycles. */
async function syncCardAfterRecurringChange(env: Env, cardId: string): Promise<void> {
  const card = await loadCard(env, cardId);
  if (!card) return;
  if (card.recurrenceRuleId) await generateForRule(env, card.recurrenceRuleId);
  const cycles = await all(env.DB,
    "SELECT id FROM card_billing_cycles WHERE card_id=? AND status IN ('open','closed')", cardId);
  for (const cy of cycles) await syncCyclePayment(env, String(cy.id));
}
async function cycleResponse(env: Env, cycleId: string) {
  const row = await first(env.DB, 'SELECT * FROM card_billing_cycles WHERE id=?', cycleId);
  if (!row) return null;
  const card = await loadCard(env, String(row.card_id));
  if (!card) return null;
  const cycle = mapCycle(row, card);
  const usage = await loadUsage(env, cycleId);
  return { card, cycle, usage, summary: await cycleSummary(env, cycle, card, usage) };
}

/** Get or create the billing cycle containing `date` for a card. */
async function ensureCurrentCycle(env: Env, cardId: string, date = today()): Promise<string | null> {
  const card = await loadCard(env, cardId);
  if (!card) return null;
  const dates = cycleDatesFor(card, date);
  const existing = await first(env.DB,
    'SELECT id FROM card_billing_cycles WHERE card_id=? AND period_end=?', cardId, dates.periodEnd);
  let cycleId: string;
  if (existing) {
    cycleId = String(existing.id);
  } else {
    cycleId = newId();
    const paymentDate = (await loadCalendar(env)).adjust(dates.paymentNominalDate, card.businessDayAdjustment);
    await run(env.DB,
      `INSERT INTO card_billing_cycles (id,card_id,period_start,period_end,payment_date,planned_yen,status)
       VALUES (?,?,?,?,?,?,'open')`,
      cycleId, cardId, dates.periodStart, dates.periodEnd, paymentDate, plannedYenForCycle(card));
  }
  await syncCyclePayment(env, cycleId);
  return cycleId;
}

/**
 * Keep the payment transaction at max(利用予定額, 記録済み利用額)
 * (or the confirmed amount). When the card is linked to a recurrence rule,
 * the payment row is the rule-generated row for the nominal payment date:
 * it is linked and its amount updated, never duplicated. A standalone row
 * is created only when no rule row exists (unlinked card, or the rule does
 * not cover that month) and the rule was not terminated before that date.
 */
async function syncCyclePayment(env: Env, cycleId: string): Promise<void> {
  const cycleRow = await first(env.DB, 'SELECT * FROM card_billing_cycles WHERE id=?', cycleId);
  if (!cycleRow) return;
  const card = await loadCard(env, String(cycleRow.card_id));
  if (!card) return;
  const cycle = mapCycle(cycleRow, card);
  const summary = await cycleSummary(env, cycle, card);
  const amount = cycle.confirmedYen != null ? cycle.confirmedYen : summary.paymentForecastYen;
  const status = cycle.status === 'confirmed' || cycle.status === 'paid' ? 'confirmed' : 'forecast';

  let txId = cycle.paymentTransactionId ?? null;
  if (txId) {
    const tx = await first(env.DB, 'SELECT id FROM transactions WHERE id=? AND deleted_at IS NULL', txId);
    if (!tx) { // regenerated or deleted: relink below
      txId = null;
      await run(env.DB, 'UPDATE card_billing_cycles SET payment_transaction_id=NULL WHERE id=?', cycleId);
    }
  }
  if (!txId && card.recurrenceRuleId) {
    const ruleRow = await first(env.DB,
      `SELECT id FROM transactions WHERE recurrence_rule_id=? AND nominal_date=?
       AND deleted_at IS NULL ORDER BY created_at LIMIT 1`,
      card.recurrenceRuleId, cycle.paymentNominalDate);
    if (ruleRow) {
      txId = String(ruleRow.id);
      await run(env.DB, 'UPDATE card_billing_cycles SET payment_transaction_id=? WHERE id=?', txId, cycleId);
    }
  }
  if (txId) {
    const tx = await first(env.DB,
      'SELECT recurrence_rule_id,status,is_overridden,amount_yen FROM transactions WHERE id=?', txId);
    // Individually overridden / confirmed / actual payment rows are
    // protected everywhere else; do not let a planned/usage sync silently
    // overwrite them back (that would be a one-sided update in reverse).
    // Instead the cycle follows the edited payment amount, so カード消込
    // shows the same value as 日別残高.
    if (tx && (Number(tx.is_overridden) === 1 || tx.status === 'actual' || tx.status === 'confirmed')) {
      const confirmed = tx.status === 'actual' || tx.status === 'confirmed';
      await run(env.DB,
        `UPDATE card_billing_cycles SET planned_yen=?, confirmed_yen=?,
         version=version+1, updated_at=datetime('now') WHERE id=?`,
        Math.max(0, Number(tx.amount_yen) - summary.recurringPlannedYen),
        confirmed ? Number(tx.amount_yen) : null, cycleId);
      return;
    }
    if (tx?.recurrence_rule_id) {
      // Rule-generated row: update the amount only, keep its date/status.
      await run(env.DB,
        "UPDATE transactions SET amount_yen=?,updated_at=datetime('now') WHERE id=?", amount, txId);
    } else {
      await run(env.DB,
        "UPDATE transactions SET amount_yen=?,scheduled_date=?,status=?,updated_at=datetime('now') WHERE id=?",
        amount, cycle.paymentDate, status, txId);
    }
    return;
  }
  if (amount <= 0) return;
  if (card.recurrenceRuleId) {
    const rule = await loadRule(env, card.recurrenceRuleId);
    // Terminated before this payment: do not resurrect a payment row.
    if (rule?.endDate && rule.endDate < cycle.paymentNominalDate) return;
  }
  const newTxId = newId();
  await insertTx(env, {
    id: newTxId, kind: 'expense', scheduledDate: cycle.paymentDate,
    nominalDate: cycle.paymentNominalDate,
    accountId: card.paymentAccountId, amountYen: amount,
    name: `${card.name} 支払い`, status: status as Transaction['status'], source: 'card_cycle',
  });
  await run(env.DB, 'UPDATE card_billing_cycles SET payment_transaction_id=? WHERE id=?', newTxId, cycleId);
}

/** Relink/resync open cycles of cards generated by a rule (after regeneration). */
async function syncLinkedCardCycles(env: Env, ruleId: string): Promise<void> {
  const cycles = await all(env.DB,
    `SELECT c.id FROM card_billing_cycles c JOIN cards k ON k.id=c.card_id
     WHERE k.recurrence_rule_id=? AND c.status IN ('open','closed')`, ruleId);
  for (const c of cycles) await syncCyclePayment(env, String(c.id));
}

/**
 * A card is current unless its linked rule was terminated before the
 * current cycle's payment nominal date (future termination keeps the card
 * until that payment has passed; termination from today hides it at once).
 */
async function isCardCurrent(env: Env, card: Card): Promise<boolean> {
  if (!card.recurrenceRuleId) return true;
  const rule = await loadRule(env, card.recurrenceRuleId);
  return !isCardTerminated(card, rule?.endDate, today());
}
app.get('/api/cards', async (c) => {
  const cards = (await all(c.env.DB,
    'SELECT * FROM cards WHERE is_active=1 ORDER BY created_at')).map(mapCard);
  const current: Card[] = [];
  for (const card of cards) if (await isCardCurrent(c.env, card)) current.push(card);
  return c.json(current);
});
app.post('/api/cards', async (c) => {
  const b = await c.req.json<Row>();
  const recurrenceRuleId = typeof b.recurrenceRuleId === 'string' && b.recurrenceRuleId
    ? b.recurrenceRuleId : null;
  let rule: RecurrenceRule | null = null;
  if (recurrenceRuleId) {
    rule = await loadRule(c.env, recurrenceRuleId);
    if (!rule) return c.json({ error: 'rule not found' }, 404);
    const dup = await first(c.env.DB,
      'SELECT id,name FROM cards WHERE recurrence_rule_id=? AND is_active=1', recurrenceRuleId);
    if (dup) {
      return c.json({ error: 'duplicate_card', existingId: String(dup.id),
        message: `この定期ルールにはカード「${dup.name}」が登録済みです。同じデータのため、更新対象外として登録しませんでした。` }, 409);
    }
  }
  const closingDay = Number(b.closingDay);
  const paymentMonthOffset = b.paymentMonthOffset == null ? 1 : Number(b.paymentMonthOffset);
  const defaultPlannedYen = b.defaultPlannedYen == null
    ? (rule ? amountForDate(rule, today()) : 0) : Number(b.defaultPlannedYen);
  if (!Number.isInteger(closingDay) || closingDay < 1 || closingDay > 31
    || !Number.isInteger(paymentMonthOffset) || paymentMonthOffset < 0 || paymentMonthOffset > 3
    || !Number.isInteger(defaultPlannedYen) || defaultPlannedYen < 0) {
    return c.json({ error: 'closingDay (1-31), paymentMonthOffset (0-3) and non-negative integer defaultPlannedYen are required' }, 400);
  }
  const id = newId();
  await run(c.env.DB,
    `INSERT INTO cards (id,name,payment_account_id,closing_day,payment_day,payment_month_offset,
      business_day_adjustment,default_planned_yen,recurrence_rule_id) VALUES (?,?,?,?,?,?,?,?,?)`,
    id, b.name ?? rule?.name, b.paymentAccountId ?? rule?.accountId, closingDay,
    b.paymentDay ?? rule?.dayOfMonth ?? 27, paymentMonthOffset,
    b.businessDayAdjustment ?? rule?.businessDayAdjustment ?? 'next',
    defaultPlannedYen, recurrenceRuleId);
  const cycleId = await ensureCurrentCycle(c.env, id);
  if (rule && cycleId) {
    // Payment rows become derived (variable + recurring) from now on.
    await generateForRule(c.env, rule.id);
    await syncCyclePayment(c.env, cycleId);
  }
  return c.json({ id, cycleId, card: await loadCard(c.env, id) }, 201);
});
/** Change a card's 変動分の見込み額: updates the card and open cycles'
 * variable part (individually overridden cycles keep their total), then
 * regenerates derived payment rows. */
app.put('/api/cards/:id/planned', async (c) => {
  const b: { plannedYen?: unknown } = await c.req.json().catch(() => ({}));
  const plannedYen = Number(b.plannedYen);
  if (!Number.isInteger(plannedYen) || plannedYen < 0) {
    return c.json({ error: 'non-negative integer plannedYen is required' }, 400);
  }
  const card = await loadCard(c.env, c.req.param('id'));
  if (!card) return c.json({ error: 'card not found' }, 404);
  if (!(await isCardCurrent(c.env, card))) {
    return c.json({ error: 'card_terminated',
      message: 'このカードの定期ルールは終了しているため、利用予定額を変更できません。' }, 409);
  }
  await run(c.env.DB,
    "UPDATE cards SET default_planned_yen=?,version=version+1,updated_at=datetime('now') WHERE id=?",
    plannedYen, card.id);
  const cycleId = await ensureCurrentCycle(c.env, card.id);
  if (cycleId) {
    const cycleRow = await first(c.env.DB, 'SELECT * FROM card_billing_cycles WHERE id=?', cycleId);
    const nominal = cycleRow ? mapCycle(cycleRow, card).paymentNominalDate : today();
    // Update every already-created open cycle from the current payment on
    // (not just the current one), stopping at a later scheduled revision.
    let later: string | undefined;
    if (card.recurrenceRuleId) {
      const rule = await loadRule(c.env, card.recurrenceRuleId);
      later = rule?.amounts.map((a) => a.effectiveFrom).filter((d) => d > nominal).sort()[0];
    }
    const openRows = await all(c.env.DB,
      `SELECT * FROM card_billing_cycles WHERE card_id=? AND status IN ('open','closed')`, card.id);
    const targetCycleIds = openRows.map((r) => mapCycle(r, card))
      .filter((cy) => cy.paymentNominalDate >= nominal && (!later || cy.paymentNominalDate < later))
      .map((cy) => cy.id);
    for (const id of targetCycleIds) {
      const row = await first(c.env.DB, 'SELECT payment_transaction_id FROM card_billing_cycles WHERE id=?', id);
      if (row?.payment_transaction_id) {
        const tx = await first(c.env.DB,
          'SELECT is_overridden,status FROM transactions WHERE id=?', String(row.payment_transaction_id));
        if (tx && (Number(tx.is_overridden) === 1 || tx.status === 'confirmed' || tx.status === 'actual')) continue;
      }
      await run(c.env.DB,
        "UPDATE card_billing_cycles SET planned_yen=?,version=version+1,updated_at=datetime('now') WHERE id=?",
        plannedYen, id);
    }
    if (card.recurrenceRuleId) {
      await generateForRule(c.env, card.recurrenceRuleId, 36, nominal);
    }
    for (const id of targetCycleIds) await syncCyclePayment(c.env, id);
  }
  return c.json(await cycleResponse(c.env, cycleId ?? ''));
});
/** Current billing cycle of a card, created on first access. */
app.post('/api/cards/:id/current-cycle', async (c) => {
  const b: { date?: unknown } = await c.req.json().catch(() => ({}));
  const date = typeof b.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.date) && addDays(b.date, 0) === b.date
    ? b.date : today();
  const cycleId = await ensureCurrentCycle(c.env, c.req.param('id'), date);
  if (!cycleId) return c.json({ error: 'card not found' }, 404);
  return c.json(await cycleResponse(c.env, cycleId));
});
app.get('/api/card-cycles', async (c) => {
  const cardId = c.req.query('cardId');
  const openCycles = cardId
    ? await all(c.env.DB,
      "SELECT id FROM card_billing_cycles WHERE card_id=? AND status IN ('open','closed')", cardId)
    : await all(c.env.DB,
      "SELECT id FROM card_billing_cycles WHERE status IN ('open','closed')");
  for (const oc of openCycles) await syncCyclePayment(c.env, String(oc.id));
  const rows = cardId
    ? await all(c.env.DB, 'SELECT * FROM card_billing_cycles WHERE card_id=? ORDER BY payment_date', cardId)
    : await all(c.env.DB, 'SELECT * FROM card_billing_cycles ORDER BY payment_date');
  const out = [];
  for (const r of rows) {
    const card = await loadCard(c.env, String(r.card_id));
    if (!card) continue;
    const cycle = mapCycle(r, card);
    out.push({ ...cycle, summary: await cycleSummary(c.env, cycle, card) });
  }
  return c.json(out);
});
app.post('/api/card-cycles', async (c) => {
  const b = await c.req.json<Row>();
  const card = typeof b.cardId === 'string' ? await loadCard(c.env, b.cardId) : null;
  if (!card) return c.json({ error: 'card not found' }, 404);
  const id = newId();
  const nominal = paymentNominalDateFor(card, String(b.periodEnd));
  const paymentDate = typeof b.paymentDate === 'string' ? b.paymentDate
    : (await loadCalendar(c.env)).adjust(nominal, card.businessDayAdjustment);
  await run(c.env.DB,
    `INSERT INTO card_billing_cycles (id,card_id,period_start,period_end,payment_date,planned_yen,status)
     VALUES (?,?,?,?,?,?,?)`,
    id, card.id, b.periodStart, b.periodEnd, paymentDate,
    b.plannedYen ?? plannedYenForCycle(card), b.status ?? 'open');
  await syncCyclePayment(c.env, id);
  return c.json({ id }, 201);
});
app.get('/api/card-usage', async (c) => c.json(await loadUsage(c.env, c.req.query('cycleId') ?? '')));
app.post('/api/card-usage', async (c) => {
  const b = await c.req.json<CardUsageItem & { cardId: string }>();
  const allocation = b.allocation === 'recurring' ? 'recurring' : 'variable';
  let occurrenceDate: string | null = null;
  if (allocation === 'recurring') {
    if (!b.recurrenceRuleId) return c.json({ error: 'recurrenceRuleId is required' }, 400);
    const cycleRow = await first(c.env.DB, 'SELECT * FROM card_billing_cycles WHERE id=?', b.cycleId);
    const card = cycleRow ? await loadCard(c.env, String(cycleRow.card_id)) : null;
    if (!cycleRow || !card) return c.json({ error: 'cycle not found' }, 404);
    const cycle = mapCycle(cycleRow, card);
    const charges = await recurringChargesForPeriod(c.env, card, cycle.periodStart, cycle.periodEnd);
    const charge = charges.find((ch) => ch.ruleId === b.recurrenceRuleId);
    if (!charge) {
      return c.json({ error: 'no_recurring_charge',
        message: 'この周期にその定期ルールの発生がありません。変動分から消し込んでください。' }, 409);
    }
    const existing = await loadUsage(c.env, b.cycleId);
    if (existing.some((u) => u.allocation === 'recurring' && u.recurrenceRuleId === b.recurrenceRuleId)) {
      return c.json({ error: 'already_confirmed',
        message: `「${charge.name}」はこの周期で確定済みです。変動分から消し込むか、確定済みの明細を削除してから記録してください。` }, 409);
    }
    occurrenceDate = charge.date;
  }
  const id = newId();
  await run(c.env.DB,
    `INSERT INTO card_usage_items (id,cycle_id,used_date,merchant,amount_yen,category_id,note,source,dedupe_key,
      allocation,recurrence_rule_id,occurrence_date)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, b.cycleId, b.usedDate, b.merchant, b.amountYen, b.categoryId ?? null, b.note ?? null,
    b.source ?? 'manual', usageDedupeKey(b.cardId, b),
    allocation, allocation === 'recurring' ? b.recurrenceRuleId : null, occurrenceDate);
  await syncCyclePayment(c.env, b.cycleId);
  return c.json({ id }, 201);
});
app.delete('/api/card-usage/:id', async (c) => {
  const row = await first(c.env.DB,
    'SELECT cycle_id FROM card_usage_items WHERE id=? AND deleted_at IS NULL', c.req.param('id'));
  if (!row) return c.json({ error: 'not found' }, 404);
  await run(c.env.DB,
    "UPDATE card_usage_items SET deleted_at=datetime('now'), updated_at=datetime('now') WHERE id=?",
    c.req.param('id'));
  await syncCyclePayment(c.env, String(row.cycle_id));
  return c.json({ ok: true });
});
app.post('/api/card-usage/bulk-preview', async (c) => {
  const b = await c.req.json<{ cardId: string; cycleId: string; items: CardUsageItem[] }>();
  const existing = await loadUsage(c.env, b.cycleId);
  return c.json(previewBulkImport(b.cardId, b.items, existing));
});
app.post('/api/card-usage/bulk-import', async (c) => {
  const b = await c.req.json<{
    cardId: string; cycleId: string; items: CardUsageItem[];
    allocationMode?: 'variable' | 'match_recurring';
  }>();
  const existing = await loadUsage(c.env, b.cycleId);
  const preview = previewBulkImport(b.cardId, b.items, existing);
  // allocationMode 'match_recurring': an item whose merchant matches a
  // recurring rule name confirms that occurrence; everything else
  // deducts from the variable part. Already-confirmed rules stay variable.
  let charges: RecurringCardCharge[] = [];
  if (b.allocationMode === 'match_recurring') {
    const cycleRow = await first(c.env.DB, 'SELECT * FROM card_billing_cycles WHERE id=?', b.cycleId);
    const card = cycleRow ? await loadCard(c.env, String(cycleRow.card_id)) : null;
    if (cycleRow && card) {
      const cycle = mapCycle(cycleRow, card);
      charges = await recurringChargesForPeriod(c.env, card, cycle.periodStart, cycle.periodEnd);
    }
  }
  const confirmedRuleIds = new Set(existing
    .filter((u) => u.allocation === 'recurring' && u.recurrenceRuleId)
    .map((u) => u.recurrenceRuleId as string));
  let confirmedCount = 0;
  const statements = preview.accepted.map((item) => {
    const charge = charges.find((ch) => !confirmedRuleIds.has(ch.ruleId)
      && merchantMatchesRule(item.merchant, ch.name));
    if (charge) { confirmedRuleIds.add(charge.ruleId); confirmedCount++; }
    return c.env.DB.prepare(
      `INSERT INTO card_usage_items (id,cycle_id,used_date,merchant,amount_yen,category_id,note,source,dedupe_key,
        allocation,recurrence_rule_id,occurrence_date)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(newId(), b.cycleId, item.usedDate, item.merchant, item.amountYen, item.categoryId ?? null,
      item.note ?? null, item.source ?? 'muse_browser', usageDedupeKey(b.cardId, item),
      charge ? 'recurring' : 'variable', charge?.ruleId ?? null, charge?.date ?? null);
  });
  if (statements.length) await c.env.DB.batch(statements);
  await syncCyclePayment(c.env, b.cycleId);
  return c.json({ imported: preview.accepted.length,
    skippedDuplicates: preview.duplicates.length, confirmedRecurring: confirmedCount });
});

// ---------- dismissed shortage warnings ----------
app.get('/api/dismissed-shortages', async (c) =>
  c.json(await all(c.env.DB, 'SELECT account_id, ym FROM dismissed_shortages')));
app.post('/api/dismissed-shortages', async (c) => {
  const b: { accountId?: string; ym?: string } = await c.req.json().catch(() => ({}));
  if (!b.accountId || !/^\d{4}-\d{2}$/.test(b.ym ?? '')) return c.json({ error: 'invalid' }, 400);
  await run(c.env.DB,
    'INSERT OR IGNORE INTO dismissed_shortages (account_id, ym) VALUES (?,?)', b.accountId, b.ym);
  return c.json({ ok: true });
});
app.delete('/api/dismissed-shortages', async (c) => {
  await run(c.env.DB, 'DELETE FROM dismissed_shortages');
  return c.json({ ok: true });
});

// ---------- taxes (card-paid, fixed payment months) ----------
app.get('/api/taxes', async (c) => c.json(await loadTaxes(c.env)));
app.put('/api/taxes', async (c) => {
  const b: { settings?: TaxSetting[]; payments?: (TaxPayment & { amountYen: number | null })[] } =
    await c.req.json().catch(() => ({}));
  const settings = b.settings ?? [];
  const payments = b.payments ?? [];
  for (const s of settings) {
    if (!taxKindDef(s.kind)) return c.json({ error: 'invalid_tax_kind', message: '税金の種類が不正です。' }, 400);
    if (s.cardId && !(await loadCard(c.env, s.cardId))) {
      return c.json({ error: 'card_not_found', message: '選択したカードが見つかりません。' }, 400);
    }
  }
  for (const p of payments) {
    const def = taxKindDef(p.kind);
    if (!def || !Number.isInteger(p.fiscalYear) || p.fiscalYear < 2000 || p.fiscalYear > 2100
      || !Number.isInteger(p.installment) || p.installment < 1 || p.installment > def.months.length
      || (p.amountYen !== null && (!Number.isInteger(p.amountYen) || p.amountYen < 0))) {
      return c.json({ error: 'invalid_tax_payment', message: '税金の金額入力が不正です。' }, 400);
    }
  }
  const before = await loadTaxes(c.env);
  const affectedCards = new Set<string>();
  for (const s of before.settings) if (s.cardId) affectedCards.add(s.cardId);
  for (const s of settings) if (s.cardId) affectedCards.add(s.cardId);
  const statements = [
    ...settings.map((s) => c.env.DB.prepare(
      `INSERT INTO tax_settings (kind, card_id) VALUES (?,?)
       ON CONFLICT (kind) DO UPDATE SET card_id=excluded.card_id`).bind(s.kind, s.cardId ?? null)),
    // amountYen null / 0 clears the entry back to 未入力.
    ...payments.filter((p) => p.amountYen === null || p.amountYen === 0).map((p) =>
      c.env.DB.prepare('DELETE FROM tax_payments WHERE kind=? AND fiscal_year=? AND installment=?')
        .bind(p.kind, p.fiscalYear, p.installment)),
    ...payments.filter((p) => p.amountYen !== null && p.amountYen > 0).map((p) =>
      c.env.DB.prepare(
        `INSERT INTO tax_payments (kind, fiscal_year, installment, amount_yen) VALUES (?,?,?,?)
         ON CONFLICT (kind, fiscal_year, installment) DO UPDATE SET amount_yen=excluded.amount_yen`)
        .bind(p.kind, p.fiscalYear, p.installment, p.amountYen)),
  ];
  if (statements.length) await c.env.DB.batch(statements);
  // Restack every card that had or now has a tax kind, so payment rows
  // (日別残高・36か月) and カード消込 move together.
  for (const cardId of affectedCards) await syncCardAfterRecurringChange(c.env, cardId);
  return c.json(await loadTaxes(c.env));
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
app.get('/api/holidays', async (c) => {
  const year = Number(c.req.query('year') ?? today().slice(0, 4));
  if (!Number.isInteger(year) || year < 1900 || year > 2200) {
    return c.json({ error: 'invalid_year', message: '年は1900〜2200で指定してください。' }, 400);
  }
  const ruleRows = await all(c.env.DB, 'SELECT * FROM holiday_rules WHERE is_active=1');
  const exRows = await all(c.env.DB, 'SELECT * FROM holiday_exceptions');
  const holidays = holidayListForYear(
    year,
    [...JAPAN_HOLIDAY_RULES, ...ruleRows.map(mapHolidayRule)],
    exRows.map(mapHolidayException),
  );
  return c.json({ year, dates: holidays.map((h) => h.date), holidays });
});
/** After a holiday change, regenerate future rows so dates stay in sync. */
async function regenerateAllRules(env: Env): Promise<void> {
  const rules = await all(env.DB, 'SELECT id FROM recurrence_rules WHERE is_active=1');
  for (const r of rules) await generateForRule(env, String(r.id), 36);
}

/** Normalize + validate a holiday-rule request body. */
function parseHolidayRuleBody(b: Row): { rule: HolidayRule } | { error: string } {
  const num = (v: unknown): number | undefined =>
    v === null || v === undefined || v === '' ? undefined : Number(v);
  const rule: HolidayRule = {
    name: typeof b.name === 'string' ? b.name.trim() : '',
    ruleType: b.ruleType as HolidayRule['ruleType'],
    month: num(b.month), day: num(b.day), weekday: num(b.weekday), nth: num(b.nth),
    specificDate: typeof b.specificDate === 'string' && b.specificDate ? b.specificDate : undefined,
    validFromYear: num(b.validFromYear), validToYear: num(b.validToYear),
    isActive: b.isActive === undefined ? true : Boolean(b.isActive),
  };
  // Drop fields that do not belong to the chosen type so stale values
  // from a type switch never linger in the DB.
  if (rule.ruleType === 'fixed') { rule.weekday = undefined; rule.nth = undefined; rule.specificDate = undefined; }
  if (rule.ruleType === 'nth_weekday') { rule.day = undefined; rule.specificDate = undefined; }
  if (rule.ruleType === 'last_weekday') { rule.day = undefined; rule.nth = undefined; rule.specificDate = undefined; }
  if (rule.ruleType === 'specific_date') {
    rule.month = undefined; rule.day = undefined; rule.weekday = undefined; rule.nth = undefined;
  }
  const error = validateHolidayRule(rule);
  return error ? { error } : { rule };
}

app.get('/api/holiday-rules', async (c) => c.json(
  (await all(c.env.DB, 'SELECT * FROM holiday_rules ORDER BY created_at, name')).map(mapHolidayRule)));
app.post('/api/holiday-rules', async (c) => {
  const parsed = parseHolidayRuleBody(await c.req.json<Row>().catch(() => ({})));
  if ('error' in parsed) return c.json({ error: 'invalid_holiday_rule', message: parsed.error }, 400);
  const r = parsed.rule;
  const id = newId();
  await run(c.env.DB,
    `INSERT INTO holiday_rules (id,name,rule_type,month,day,weekday,nth,specific_date,valid_from_year,valid_to_year,is_active)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    id, r.name, r.ruleType, r.month ?? null, r.day ?? null, r.weekday ?? null, r.nth ?? null,
    r.specificDate ?? null, r.validFromYear ?? null, r.validToYear ?? null, r.isActive ? 1 : 0);
  await regenerateAllRules(c.env);
  return c.json({ ...r, id }, 201);
});
app.put('/api/holiday-rules/:id', async (c) => {
  const existing = await first(c.env.DB, 'SELECT * FROM holiday_rules WHERE id=?', c.req.param('id'));
  if (!existing) return c.json({ error: 'not_found', message: '対象の休日ルールが見つかりません。' }, 404);
  const parsed = parseHolidayRuleBody(await c.req.json<Row>().catch(() => ({})));
  if ('error' in parsed) return c.json({ error: 'invalid_holiday_rule', message: parsed.error }, 400);
  const r = parsed.rule;
  await run(c.env.DB,
    `UPDATE holiday_rules SET name=?,rule_type=?,month=?,day=?,weekday=?,nth=?,specific_date=?,
       valid_from_year=?,valid_to_year=?,is_active=?,updated_at=datetime('now') WHERE id=?`,
    r.name, r.ruleType, r.month ?? null, r.day ?? null, r.weekday ?? null, r.nth ?? null,
    r.specificDate ?? null, r.validFromYear ?? null, r.validToYear ?? null, r.isActive ? 1 : 0,
    c.req.param('id'));
  await regenerateAllRules(c.env);
  return c.json({ ...r, id: c.req.param('id') });
});
app.delete('/api/holiday-rules/:id', async (c) => {
  const existing = await first(c.env.DB, 'SELECT * FROM holiday_rules WHERE id=?', c.req.param('id'));
  if (!existing) return c.json({ error: 'not_found', message: '対象の休日ルールが見つかりません。' }, 404);
  await run(c.env.DB, 'DELETE FROM holiday_rules WHERE id=?', c.req.param('id'));
  await regenerateAllRules(c.env);
  return c.json({ ok: true });
});

app.get('/api/holiday-exceptions', async (c) => c.json(
  (await all(c.env.DB, 'SELECT * FROM holiday_exceptions ORDER BY date, created_at')).map(mapHolidayException)));
app.post('/api/holiday-exceptions', async (c) => {
  const b = await c.req.json<Row>().catch(() => ({} as Row));
  const ex: HolidayException = {
    date: typeof b.date === 'string' ? b.date : '',
    exceptionType: b.exceptionType as HolidayException['exceptionType'],
    name: typeof b.name === 'string' && b.name.trim() ? b.name.trim() : undefined,
  };
  const error = validateHolidayException(ex);
  if (error) return c.json({ error: 'invalid_holiday_exception', message: error }, 400);
  const duplicate = await first(c.env.DB,
    'SELECT id FROM holiday_exceptions WHERE date=? AND exception_type=?', ex.date, ex.exceptionType);
  if (duplicate) {
    return c.json({ error: 'duplicate', message: '同じ日付・種別の例外が既に登録されています。' }, 409);
  }
  const id = newId();
  await run(c.env.DB, 'INSERT INTO holiday_exceptions (id,date,exception_type,name,note) VALUES (?,?,?,?,?)',
    id, ex.date, ex.exceptionType, ex.name ?? null,
    typeof b.note === 'string' ? b.note : null);
  await regenerateAllRules(c.env);
  return c.json({ ...ex, id }, 201);
});
app.delete('/api/holiday-exceptions/:id', async (c) => {
  const existing = await first(c.env.DB, 'SELECT * FROM holiday_exceptions WHERE id=?', c.req.param('id'));
  if (!existing) return c.json({ error: 'not_found', message: '対象の休日例外が見つかりません。' }, 404);
  await run(c.env.DB, 'DELETE FROM holiday_exceptions WHERE id=?', c.req.param('id'));
  await regenerateAllRules(c.env);
  return c.json({ ok: true });
});

// ---------- dashboard ----------
app.get('/api/dashboard', async (c) => {
  const accounts = await loadAccounts(c.env);
  const txs = await loadTransactions(c.env);
  const horizon = addMonths(today(), 36);
  const dismissed = await all(c.env.DB, 'SELECT account_id, ym FROM dismissed_shortages');
  const shortages = accounts.map((a) => findShortage(a, txs, horizon,
    dismissed.filter((d) => String(d.account_id) === a.id).map((d) => String(d.ym)))).filter(Boolean);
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
  const dismissed = await all(env.DB, 'SELECT account_id, ym FROM dismissed_shortages');
  for (const account of accounts) {
    const shortage = findShortage(account, txs, horizon,
      dismissed.filter((d) => String(d.account_id) === account.id).map((d) => String(d.ym)));
    const state = await first(env.DB, 'SELECT * FROM notification_states WHERE account_id=?', account.id);
    if (shortage) {
      // A different breach month (e.g. the next month after the previous
      // one was confirmed/dismissed) is a new warning; within the same
      // month, only an earlier date or a larger shortage re-notifies.
      const isNewOrWorse = !state || state.resolved_at
        || shortage.firstBelowDate.slice(0, 7) !== String(state.first_below_date).slice(0, 7)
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
