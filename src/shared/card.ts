import type { ISODate } from './types';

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
