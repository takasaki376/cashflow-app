import { addDays, addMonths, lastDayOfMonth } from './dates';
import type { Card, ISODate } from './types';

export interface CardUsageItem {
  id?: string;
  cycleId: string;
  usedDate: ISODate;
  merchant: string;
  amountYen: number; // negative for refunds/cancellations
  categoryId?: string;
  note?: string;
  source?: 'manual' | 'muse_browser' | 'csv_import';
}

export interface CardCycleSummary {
  plannedYen: number;
  recordedYen: number;
  remainingYen: number; // planned - recorded (can go negative)
  paymentForecastYen: number; // max(planned, recorded)
  usagePercent: number;
}

export function summarizeCycle(plannedYen: number, items: CardUsageItem[]): CardCycleSummary {
  const recorded = items.reduce((s, i) => s + i.amountYen, 0);
  return {
    plannedYen,
    recordedYen: recorded,
    remainingYen: plannedYen - recorded,
    paymentForecastYen: Math.max(plannedYen, recorded),
    usagePercent: plannedYen > 0 ? Math.round((recorded / plannedYen) * 100) : 0,
  };
}

/** Stable duplicate-detection key: card + date + normalized merchant + amount. */
export function usageDedupeKey(cardId: string, item: Pick<CardUsageItem, 'usedDate' | 'merchant' | 'amountYen'>): string {
  const merchant = item.merchant.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  return `${cardId}|${item.usedDate}|${merchant}|${item.amountYen}`;
}

export interface BulkPreview<T extends CardUsageItem> {
  accepted: T[];
  duplicates: T[];
  totalYen: number;
  acceptedTotalYen: number;
}

export function previewBulkImport<T extends CardUsageItem>(
  cardId: string,
  incoming: T[],
  existing: CardUsageItem[],
): BulkPreview<T> {
  const seen = new Set(existing.map((i) => usageDedupeKey(cardId, i)));
  const accepted: T[] = [];
  const duplicates: T[] = [];
  for (const item of incoming) {
    const key = usageDedupeKey(cardId, item);
    if (seen.has(key)) duplicates.push(item);
    else {
      accepted.push(item);
      seen.add(key);
    }
  }
  return {
    accepted,
    duplicates,
    totalYen: incoming.reduce((s, i) => s + i.amountYen, 0),
    acceptedTotalYen: accepted.reduce((s, i) => s + i.amountYen, 0),
  };
}

/** Parse pasted lines: `YYYY-MM-DD<tab or comma>merchant<tab or comma>amount`. */
export function parseUsageText(text: string, cycleId: string): CardUsageItem[] {
  const items: CardUsageItem[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = (trimmed.includes('\t') ? trimmed.split('\t') : trimmed.split(',')).map((p) => p.trim());
    if (parts.length < 3) continue;
    const [date, merchant, amountRaw] = parts;
    const amount = Number(amountRaw.replace(/[¥円,\s]/g, ''));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !merchant || Number.isNaN(amount)) continue;
    items.push({ cycleId, usedDate: date, merchant, amountYen: amount, source: 'muse_browser' });
  }
  return items;
}


export type CardTerms = Pick<Card, 'closingDay' | 'paymentDay' | 'paymentMonthOffset'>;

export interface CardCycleDates {
  periodStart: ISODate;
  periodEnd: ISODate;
  paymentNominalDate: ISODate;
}

const clampedDay = (ym: string, day: number): ISODate => {
  const [y, m] = ym.split('-').map(Number);
  return `${ym}-${String(Math.min(day, lastDayOfMonth(y, m))).padStart(2, '0')}`;
};

/** Closing date of the cycle containing `date` (the first closing on/after it). */
export function closingDateFor(terms: CardTerms, date: ISODate): ISODate {
  const thisMonth = clampedDay(date.slice(0, 7), terms.closingDay);
  if (date <= thisMonth) return thisMonth;
  return clampedDay(addMonths(`${date.slice(0, 7)}-01`, 1).slice(0, 7), terms.closingDay);
}

/** Nominal payment date for a cycle closing on `periodEnd`. */
export function paymentNominalDateFor(terms: CardTerms, periodEnd: ISODate): ISODate {
  const ym = addMonths(`${periodEnd.slice(0, 7)}-01`, terms.paymentMonthOffset).slice(0, 7);
  return clampedDay(ym, terms.paymentDay);
}

/**
 * Usage period and nominal payment date of the billing cycle containing
 * `date`. The period runs from the day after the previous closing date to
 * the closing date; payment is `paymentMonthOffset` months after the
 * closing month, on `paymentDay` (clamped to month end).
 */
export function cycleDatesFor(terms: CardTerms, date: ISODate): CardCycleDates {
  const periodEnd = closingDateFor(terms, date);
  const prevClosing = clampedDay(addMonths(`${periodEnd.slice(0, 7)}-01`, -1).slice(0, 7), terms.closingDay);
  return {
    periodStart: addDays(prevClosing, 1),
    periodEnd,
    paymentNominalDate: paymentNominalDateFor(terms, periodEnd),
  };
}

/**
 * 利用予定額 for a new cycle: cards.default_planned_yen. It is the same
 * value as the linked recurrence rule's amount (one field on screen, stored
 * in both places and kept in sync by every edit path).
 */
export function plannedYenForCycle(card: Pick<Card, 'defaultPlannedYen'>): number {
  return card.defaultPlannedYen;
}

/**
 * A card stops being current once its linked rule was terminated before
 * the current cycle's payment nominal date. A future termination keeps
 * the card visible until that payment has passed.
 */
export function isCardTerminated(
  terms: CardTerms, ruleEndDate: ISODate | undefined, date: ISODate,
): boolean {
  if (!ruleEndDate) return false;
  return ruleEndDate < cycleDatesFor(terms, date).paymentNominalDate;
}
