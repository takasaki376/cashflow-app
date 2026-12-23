import type { ISODate, RecurrenceRule, Transaction } from './types';
import { addDays, addMonths, lastDayOfMonth } from './dates';
import { BusinessCalendar } from './holidays';

export function amountForDate(rule: RecurrenceRule, nominalDate: ISODate): number {
  const sorted = [...rule.amounts].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  let amount = sorted[0]?.amountYen ?? 0;
  for (const entry of sorted) if (entry.effectiveFrom <= nominalDate) amount = entry.amountYen;
  return amount;
}

export interface GeneratedOccurrence {
  occurrenceIndex: number; // 1-based
  nominalDate: ISODate;
  scheduledDate: ISODate;
  amountYen: number;
}

/** Nominal dates for a rule, from startDate, bounded by endDate/maxOccurrences/horizon. */
export function generateOccurrences(
  rule: RecurrenceRule,
  horizonEnd: ISODate,
  calendar = new BusinessCalendar(),
): GeneratedOccurrence[] {
  if (!rule.isActive) return [];
  const out: GeneratedOccurrence[] = [];
  const startYm = rule.startDate.slice(0, 7);
  for (let i = 0; ; i++) {
    const ym = addMonths(`${startYm}-01`, i * rule.intervalMonths).slice(0, 7);
    const [y, m] = ym.split('-').map(Number);
    const day = rule.isMonthEnd ? lastDayOfMonth(y, m) : Math.min(rule.dayOfMonth, lastDayOfMonth(y, m));
    const nominal = `${ym}-${String(day).padStart(2, '0')}`;
    if (nominal < rule.startDate) continue;
    if (nominal > horizonEnd) break;
    if (rule.endDate && nominal > rule.endDate) break;
    const index = out.length + 1;
    if (rule.maxOccurrences && index > rule.maxOccurrences) break;
    out.push({
      occurrenceIndex: index,
      nominalDate: nominal,
      scheduledDate: calendar.adjust(nominal, rule.businessDayAdjustment),
      amountYen: amountForDate(rule, nominal),
    });
    if (i > 1200) break; // safety
  }
  return out;
}

export function occurrenceToTransaction(rule: RecurrenceRule, occ: GeneratedOccurrence, id: string): Transaction {
  return {
    id,
    kind: rule.kind,
    scheduledDate: occ.scheduledDate,
    nominalDate: occ.nominalDate,
    accountId: rule.accountId,
    fromAccountId: rule.fromAccountId,
    toAccountId: rule.toAccountId,
    amountYen: occ.amountYen,
    name: rule.name,
    categoryId: rule.categoryId,
    status: rule.defaultStatus,
    recurrenceRuleId: rule.id,
    occurrenceIndex: occ.occurrenceIndex,
    isOverridden: false,
    source: 'recurrence',
  };
}

/**
 * Regeneration plan after a rule change: rows that may be recreated vs.
 * protected rows (actualized or individually overridden) that must not change.
 */
export function planRegeneration(
  existing: Transaction[],
  today: ISODate,
  fromDate?: ISODate,
): { recreate: Transaction[]; protect: Transaction[] } {
  const recreate: Transaction[] = [];
  const protect: Transaction[] = [];
  for (const t of existing) {
    const nominalDate = t.nominalDate ?? t.scheduledDate;
    // Rows before fromDate are out of scope for this regeneration entirely.
    const protectedRow = (fromDate !== undefined && nominalDate < fromDate)
      || t.isOverridden || t.status === 'actual' || t.status === 'confirmed' || nominalDate < today;
    (protectedRow ? protect : recreate).push(t);
  }
  return { recreate, protect };
}

export type ProtectionReason = 'past' | 'actual' | 'confirmed' | 'overridden';

/** Why a materialized row must not be recreated, or null if it may be. */
export function protectionReason(t: Transaction, today: ISODate): ProtectionReason | null {
  if ((t.nominalDate ?? t.scheduledDate) < today) return 'past';
  if (t.status === 'actual') return 'actual';
  if (t.status === 'confirmed') return 'confirmed';
  if (t.isOverridden) return 'overridden';
  return null;
}

export interface AmountRevisionChange {
  transactionId: string;
  nominalDate: ISODate;
  scheduledDate: ISODate;
  oldAmountYen: number;
  newAmountYen: number;
}

export interface AmountRevisionPreview {
  effectiveFrom: ISODate;
  amountYen: number;
  changes: AmountRevisionChange[];
  changedCount: number;
  protectedCount: number;
  protectedBreakdown: Record<ProtectionReason, number>;
  unchangedCount: number;
}

/** Rule with an amount entry inserted/replaced at effectiveFrom (in memory only). */
export function ruleWithAmount(rule: RecurrenceRule, effectiveFrom: ISODate, amountYen: number): RecurrenceRule {
  const amounts = rule.amounts.filter((a) => a.effectiveFrom !== effectiveFrom);
  amounts.push({ effectiveFrom, amountYen });
  return { ...rule, amounts };
}

/**
 * Preview an amount revision: rows whose nominal date is on/after
 * effectiveFrom get the revised amount (later amount entries still win),
 * except protected rows (past / actual / confirmed / individually
 * overridden), which never change. Rows before effectiveFrom are untouched
 * and not counted.
 */
export function previewAmountRevision(
  rule: RecurrenceRule,
  existing: Transaction[],
  effectiveFrom: ISODate,
  amountYen: number,
  today: ISODate,
): AmountRevisionPreview {
  const revised = ruleWithAmount(rule, effectiveFrom, amountYen);
  const changes: AmountRevisionChange[] = [];
  const protectedBreakdown: Record<ProtectionReason, number> = { past: 0, actual: 0, confirmed: 0, overridden: 0 };
  let unchangedCount = 0;
  const rows = existing
    .filter((t) => t.recurrenceRuleId === rule.id && !t.deletedAt)
    .sort((a, b) => (a.nominalDate ?? a.scheduledDate).localeCompare(b.nominalDate ?? b.scheduledDate));
  for (const t of rows) {
    const nominalDate = t.nominalDate ?? t.scheduledDate;
    if (nominalDate < effectiveFrom) continue;
    const reason = protectionReason(t, today);
    if (reason) { protectedBreakdown[reason]++; continue; }
    const newAmountYen = amountForDate(revised, nominalDate);
    if (newAmountYen === t.amountYen) { unchangedCount++; continue; }
    changes.push({
      transactionId: t.id, nominalDate, scheduledDate: t.scheduledDate,
      oldAmountYen: t.amountYen, newAmountYen,
    });
  }
  const protectedCount = Object.values(protectedBreakdown).reduce((s, n) => s + n, 0);
  return { effectiveFrom, amountYen, changes, changedCount: changes.length, protectedCount, protectedBreakdown, unchangedCount };
}

/**
 * Apply an amount revision directly to materialized rows (demo mode, where
 * there is no rule amount history): unprotected rows of the rule on/after
 * effectiveFrom are overwritten with the new amount.
 */
export function reviseTransactionAmounts(
  transactions: Transaction[],
  ruleId: string,
  effectiveFrom: ISODate,
  amountYen: number,
  today: ISODate,
): { transactions: Transaction[]; changedCount: number; protectedCount: number; protectedBreakdown: Record<ProtectionReason, number> } {
  const protectedBreakdown: Record<ProtectionReason, number> = { past: 0, actual: 0, confirmed: 0, overridden: 0 };
  let changedCount = 0;
  const next = transactions.map((t) => {
    if (t.recurrenceRuleId !== ruleId || t.deletedAt) return t;
    if ((t.nominalDate ?? t.scheduledDate) < effectiveFrom) return t;
    const reason = protectionReason(t, today);
    if (reason) { protectedBreakdown[reason]++; return t; }
    if (t.amountYen === amountYen) return t;
    changedCount++;
    return { ...t, amountYen };
  });
  const protectedCount = Object.values(protectedBreakdown).reduce((s, n) => s + n, 0);
  return { transactions: next, changedCount, protectedCount, protectedBreakdown };
}

/** True when two rules would generate exactly the same occurrences. */
export function isSameRecurrenceRule(a: RecurrenceRule, b: RecurrenceRule): boolean {
  const norm = (r: RecurrenceRule) => JSON.stringify({
    name: r.name.trim(), kind: r.kind,
    accountId: r.accountId ?? null, fromAccountId: r.fromAccountId ?? null,
    toAccountId: r.toAccountId ?? null, categoryId: r.categoryId ?? null, cardId: r.cardId ?? null,
    intervalMonths: r.intervalMonths ?? 1, dayOfMonth: r.dayOfMonth ?? 1,
    isMonthEnd: !!r.isMonthEnd, startDate: r.startDate, endDate: r.endDate ?? null,
    maxOccurrences: r.maxOccurrences ?? null,
    businessDayAdjustment: r.businessDayAdjustment ?? 'none',
    defaultStatus: r.defaultStatus ?? 'forecast',
    amounts: [...(r.amounts ?? [])].sort((x, y) => x.effectiveFrom.localeCompare(y.effectiveFrom))
      .map((x) => [x.effectiveFrom, x.amountYen]),
  });
  return norm(a) === norm(b);
}

export interface TerminationTarget {
  transactionId: string;
  nominalDate: ISODate;
  scheduledDate: ISODate;
  amountYen: number;
}

export interface TerminationPreview {
  fromDate: ISODate;
  /** Rule end_date to set on termination: the day before fromDate. */
  endDate: ISODate;
  targets: TerminationTarget[];
  deleteCount: number;
  totalAmountYen: number;
  protectedCount: number;
  protectedBreakdown: Record<ProtectionReason, number>;
  firstNominalDate: ISODate | null;
  lastNominalDate: ISODate | null;
}

/**
 * Preview terminating a recurrence rule (e.g. mortgage paid off in full):
 * materialized rows whose nominal date is on/after fromDate are deleted,
 * except protected rows (past / actual / confirmed / individually
 * overridden), which always remain. Rows before fromDate are untouched
 * and not counted.
 */
export function previewTermination(
  ruleId: string,
  existing: Transaction[],
  fromDate: ISODate,
  today: ISODate,
): TerminationPreview {
  const targets: TerminationTarget[] = [];
  const protectedBreakdown: Record<ProtectionReason, number> = { past: 0, actual: 0, confirmed: 0, overridden: 0 };
  const rows = existing
    .filter((t) => t.recurrenceRuleId === ruleId && !t.deletedAt)
    .sort((a, b) => (a.nominalDate ?? a.scheduledDate).localeCompare(b.nominalDate ?? b.scheduledDate));
  for (const t of rows) {
    const nominalDate = t.nominalDate ?? t.scheduledDate;
    if (nominalDate < fromDate) continue;
    const reason = protectionReason(t, today);
    if (reason) { protectedBreakdown[reason]++; continue; }
    targets.push({
      transactionId: t.id, nominalDate, scheduledDate: t.scheduledDate, amountYen: t.amountYen,
    });
  }
  const protectedCount = Object.values(protectedBreakdown).reduce((s, n) => s + n, 0);
  return {
    fromDate,
    endDate: addDays(fromDate, -1),
    targets,
    deleteCount: targets.length,
    totalAmountYen: targets.reduce((s, t) => s + t.amountYen, 0),
    protectedCount,
    protectedBreakdown,
    firstNominalDate: targets[0]?.nominalDate ?? null,
    lastNominalDate: targets[targets.length - 1]?.nominalDate ?? null,
  };
}

/**
 * Apply a termination directly to materialized rows (demo mode, where there
 * is no rule record to set end_date on): unprotected rows of the rule
 * on/after fromDate are removed, everything else is kept.
 */
export function terminateTransactions(
  transactions: Transaction[],
  ruleId: string,
  fromDate: ISODate,
  today: ISODate,
): { transactions: Transaction[]; deletedCount: number; totalAmountYen: number; protectedCount: number; protectedBreakdown: Record<ProtectionReason, number> } {
  const preview = previewTermination(ruleId, transactions, fromDate, today);
  const targetIds = new Set(preview.targets.map((t) => t.transactionId));
  return {
    transactions: transactions.filter((t) => !targetIds.has(t.id)),
    deletedCount: preview.deleteCount,
    totalAmountYen: preview.totalAmountYen,
    protectedCount: preview.protectedCount,
    protectedBreakdown: preview.protectedBreakdown,
  };
}
