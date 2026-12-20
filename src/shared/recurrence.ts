import type { ISODate, RecurrenceRule, Transaction } from './types';
import { addMonths, lastDayOfMonth } from './dates';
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
export function planRegeneration(existing: Transaction[], today: ISODate): { recreate: Transaction[]; protect: Transaction[] } {
  const recreate: Transaction[] = [];
  const protect: Transaction[] = [];
  for (const t of existing) {
    const protectedRow = t.isOverridden || t.status === 'actual' || t.status === 'confirmed' || (t.nominalDate ?? t.scheduledDate) < today;
    (protectedRow ? protect : recreate).push(t);
  }
  return { recreate, protect };
}
