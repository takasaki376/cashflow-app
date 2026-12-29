import type { RecurringCardCharge } from './card';
import type { ISODate } from './types';

/**
 * Taxes paid by card on fixed months every year, kept separate from
 * recurrence rules: the payment months are fixed per tax kind and only
 * the amount is entered each year, per installment.
 *
 * A fiscal year's installments start in that calendar year; months marked
 * yearOffset 1 fall in the following calendar year (e.g. 住民税 FY2026
 * pays 2026-06, 2026-08, 2026-10, 2027-01).
 *
 * Each installment is charged to the card on the 1st of its payment
 * month, so it always lands in the billing cycle closing that month and
 * is debited the following month (for the usual paymentMonthOffset 1),
 * like a fixed recurring card charge. It creates no bank transaction of
 * its own: the card payment row carries the amount (no double counting).
 */
export type TaxKind = 'resident' | 'property' | 'income';

export interface TaxKindDef {
  kind: TaxKind;
  name: string;
  /** Payment months in installment order. */
  months: { month: number; yearOffset: 0 | 1 }[];
}

export const TAX_KINDS: TaxKindDef[] = [
  {
    kind: 'resident', name: '住民税',
    months: [
      { month: 6, yearOffset: 0 }, { month: 8, yearOffset: 0 },
      { month: 10, yearOffset: 0 }, { month: 1, yearOffset: 1 },
    ],
  },
  {
    kind: 'property', name: '固定資産税',
    months: [
      { month: 5, yearOffset: 0 }, { month: 7, yearOffset: 0 },
      { month: 12, yearOffset: 0 }, { month: 2, yearOffset: 1 },
    ],
  },
  {
    kind: 'income', name: '所得税',
    months: [
      { month: 7, yearOffset: 0 }, { month: 10, yearOffset: 0 },
      { month: 3, yearOffset: 1 },
    ],
  },
];

export const taxKindDef = (kind: string): TaxKindDef | undefined =>
  TAX_KINDS.find((d) => d.kind === kind);

/** Card charged for each tax kind; undefined = not stacked anywhere. */
export interface TaxSetting {
  kind: TaxKind;
  cardId?: string;
}

/** One entered installment amount. Missing entry = 未入力 (not charged). */
export interface TaxPayment {
  kind: TaxKind;
  fiscalYear: number;
  /** 1-based installment index within the fiscal year. */
  installment: number;
  amountYen: number;
}

/** Charge date (1st of the payment month) for one installment. */
export function taxPaymentDate(kind: TaxKind, fiscalYear: number, installment: number): ISODate | null {
  const def = taxKindDef(kind);
  const entry = def?.months[installment - 1];
  if (!def || !entry) return null;
  const year = fiscalYear + entry.yearOffset;
  return `${year}-${String(entry.month).padStart(2, '0')}-01`;
}

/** Stable charge id so card usage can confirm a tax installment. */
export const taxChargeId = (kind: TaxKind): string => `tax:${kind}`;

/**
 * Tax charges for one card in a billing period, in the same shape as
 * recurring-rule charges so summarizeCycle stacks them identically.
 * Unentered installments and kinds without a card produce no charge.
 */
export function taxChargesForPeriod(
  settings: TaxSetting[],
  payments: TaxPayment[],
  cardId: string,
  periodStart: ISODate,
  periodEnd: ISODate,
): RecurringCardCharge[] {
  const charges: RecurringCardCharge[] = [];
  for (const setting of settings) {
    if (setting.cardId !== cardId) continue;
    const def = taxKindDef(setting.kind);
    if (!def) continue;
    for (const p of payments) {
      if (p.kind !== setting.kind || p.amountYen <= 0) continue;
      const date = taxPaymentDate(p.kind, p.fiscalYear, p.installment);
      if (!date || date < periodStart || date > periodEnd) continue;
      charges.push({
        ruleId: taxChargeId(p.kind),
        name: `${def.name}（${p.fiscalYear}年度 第${p.installment}回）`,
        date,
        forecastYen: p.amountYen,
      });
    }
  }
  return charges.sort((a, b) => a.date.localeCompare(b.date));
}
