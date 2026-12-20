import { describe, expect, it } from 'vitest';
import { balanceOn, dailyBalances, expandMovements, findShortage, monthlySummaries } from './balance';
import { BusinessCalendar, equinoxDay, holidaySetForYear } from './holidays';
import { generateOccurrences, planRegeneration } from './recurrence';
import { parseUsageText, previewBulkImport, summarizeCycle } from './card';
import type { Account, RecurrenceRule, Transaction } from './types';

const account = (id: string, base = 500_000, min = 0): Account => ({
  id, name: id, displayOrder: 1, baseDate: '2026-12-20', baseBalanceYen: base, minimumBalanceYen: min, isActive: true,
});
const tx = (partial: Partial<Transaction>): Transaction => ({
  id: Math.random().toString(36), kind: 'expense', scheduledDate: '2026-12-25', amountYen: 1000,
  name: 'x', status: 'forecast', ...partial,
});

describe('balance calculation', () => {
  it('daily month-end agrees with monthly aggregation', () => {
    const a = account('a');
    const txs = [
      tx({ kind: 'income', accountId: 'a', scheduledDate: '2026-12-25', amountYen: 300_000 }),
      tx({ kind: 'expense', accountId: 'a', scheduledDate: '2026-12-28', amountYen: 120_000 }),
      tx({ kind: 'expense', accountId: 'a', scheduledDate: '2027-01-27', amountYen: 120_000 }),
      tx({ kind: 'income', accountId: 'a', scheduledDate: '2027-02-25', amountYen: 300_000 }),
    ];
    const daily = dailyBalances(a, txs, '2027-02-28');
    const monthly = monthlySummaries([a], txs, '2026-12', 3);
    for (const m of monthly) {
      const monthRows = daily.filter((d) => d.date.startsWith(m.ym));
      expect(monthRows[monthRows.length - 1].balanceYen).toBe(m.endBalanceYen);
    }
    expect(monthly[0].netYen).toBe(180_000);
  });

  it('transfer moves both accounts and keeps the total unchanged', () => {
    const a = account('a'); const b = account('b', 100_000);
    const txs = [tx({ kind: 'transfer', fromAccountId: 'a', toAccountId: 'b', amountYen: 50_000 })];
    expect(balanceOn(a, txs, '2026-12-31')).toBe(450_000);
    expect(balanceOn(b, txs, '2026-12-31')).toBe(150_000);
    expect(expandMovements(txs).reduce((s, m) => s + m.amountYen, 0)).toBe(0);
  });

  it('cancelled and deleted rows are excluded', () => {
    const a = account('a');
    const txs = [
      tx({ accountId: 'a', amountYen: 10_000, status: 'cancelled' }),
      tx({ accountId: 'a', amountYen: 10_000, deletedAt: '2026-12-21T00:00:00Z' }),
    ];
    expect(balanceOn(a, txs, '2026-12-31')).toBe(500_000);
  });

  it('finds the first day below the minimum balance', () => {
    const a = account('a', 100_000, 50_000);
    const txs = [tx({ accountId: 'a', scheduledDate: '2027-01-10', amountYen: 80_000 })];
    const shortage = findShortage(a, txs, '2027-03-31');
    expect(shortage?.firstBelowDate).toBe('2027-01-10');
    expect(shortage?.shortageYen).toBe(30_000);
  });
});

describe('business calendar', () => {
  const cal = new BusinessCalendar();
  it('adjusts to previous/next business day over weekends', () => {
    // 2027-04-25 is a Sunday; previous business day is Friday 2027-04-23.
    expect(cal.adjust('2027-04-25', 'previous')).toBe('2027-04-23');
    // 2026-12-27 is a Sunday; next business day is Monday 2026-12-28.
    expect(cal.adjust('2026-12-27', 'next')).toBe('2026-12-28');
    expect(cal.adjust('2026-12-27', 'none')).toBe('2026-12-27');
  });
  it('treats Dec 31 - Jan 3 as bank holidays', () => {
    expect(cal.isBusinessDay('2026-12-31')).toBe(false);
    expect(cal.isBusinessDay('2027-01-02')).toBe(false);
    expect(cal.isBusinessDay('2027-01-03')).toBe(false);
    expect(cal.adjust('2026-12-31', 'next')).toBe('2027-01-04');
  });
  it('includes national holidays, substitute holidays and equinoxes', () => {
    const holidays = holidaySetForYear(2027);
    expect(holidays.has('2027-01-01')).toBe(true); // 元日 (Friday)
    expect(holidays.has(equinoxDay(2027, 'spring'))).toBe(true);
    // 2027-03-21 (spring equinox) is a Sunday, so 03-22 is a substitute holiday.
    expect(holidays.has('2027-03-22')).toBe(true);
  });
  it('respects rule validity years and exceptions (one-off holiday changes)', () => {
    const rules = [{ name: '特別休日', ruleType: 'specific_date' as const, specificDate: '2028-07-24' }];
    expect(holidaySetForYear(2028, rules, [], false).has('2028-07-24')).toBe(true);
    expect(holidaySetForYear(2029, rules, [], false).has('2029-07-24')).toBe(false);
    const withException = holidaySetForYear(2027, undefined, [
      { date: '2027-05-06', exceptionType: 'add_holiday' },
      { date: '2027-05-03', exceptionType: 'make_business_day' },
    ]);
    expect(withException.has('2027-05-06')).toBe(true);
    expect(withException.has('2027-05-03')).toBe(false);
  });
});

describe('recurrence materialization', () => {
  const rule: RecurrenceRule = {
    id: 'r1', name: '給与', kind: 'income', accountId: 'a', intervalMonths: 1, dayOfMonth: 25,
    startDate: '2026-12-25', businessDayAdjustment: 'previous', defaultStatus: 'forecast', isActive: true,
    amounts: [{ effectiveFrom: '2026-12-01', amountYen: 300_000 }, { effectiveFrom: '2027-04-01', amountYen: 310_000 }],
  };
  it('generates 36 months with business-day adjustment and amount history', () => {
    const occ = generateOccurrences(rule, '2029-11-30');
    expect(occ.length).toBe(36);
    expect(occ[0]).toMatchObject({ nominalDate: '2026-12-25', scheduledDate: '2026-12-25', amountYen: 300_000 });
    const april = occ.find((o) => o.nominalDate === '2027-04-25');
    expect(april?.scheduledDate).toBe('2027-04-23'); // Sunday -> Friday
    expect(april?.amountYen).toBe(310_000);
  });
  it('stops at maxOccurrences (installments)', () => {
    const occ = generateOccurrences({ ...rule, maxOccurrences: 12 }, '2030-12-31');
    expect(occ.length).toBe(12);
    expect(occ[11].occurrenceIndex).toBe(12);
  });
  it('protects overridden and actualized rows on regeneration', () => {
    const rows = [
      tx({ recurrenceRuleId: 'r1', nominalDate: '2027-01-25', scheduledDate: '2027-01-25' }),
      tx({ recurrenceRuleId: 'r1', nominalDate: '2027-02-25', scheduledDate: '2027-02-25', isOverridden: true }),
      tx({ recurrenceRuleId: 'r1', nominalDate: '2027-03-25', scheduledDate: '2027-03-25', status: 'actual' }),
    ];
    const plan = planRegeneration(rows, '2026-12-20');
    expect(plan.recreate.length).toBe(1);
    expect(plan.protect.length).toBe(2);
  });
});

describe('card reconciliation', () => {
  it('computes remaining and payment forecast', () => {
    const items = [
      { cycleId: 'c1', usedDate: '2026-12-03', merchant: '店A', amountYen: 50_000 },
      { cycleId: 'c1', usedDate: '2026-12-08', merchant: '店B', amountYen: 30_000 },
    ];
    expect(summarizeCycle(120_000, items)).toMatchObject({ recordedYen: 80_000, remainingYen: 40_000, paymentForecastYen: 120_000 });
    const over = [...items, { cycleId: 'c1', usedDate: '2026-12-10', merchant: '店C', amountYen: 70_000 }];
    expect(summarizeCycle(120_000, over)).toMatchObject({ remainingYen: -30_000, paymentForecastYen: 150_000 });
  });
  it('previews bulk import with duplicate detection (incl. refunds)', () => {
    const existing = [{ cycleId: 'c1', usedDate: '2026-12-03', merchant: '店A', amountYen: 50_000 }];
    const incoming = [
      { cycleId: 'c1', usedDate: '2026-12-03', merchant: '店A', amountYen: 50_000 },
      { cycleId: 'c1', usedDate: '2026-12-09', merchant: '店D', amountYen: -3_000 },
    ];
    const preview = previewBulkImport('card1', incoming, existing);
    expect(preview.accepted.length).toBe(1);
    expect(preview.duplicates.length).toBe(1);
    expect(preview.acceptedTotalYen).toBe(-3_000);
  });
  it('parses pasted usage lines', () => {
    const items = parseUsageText('2026-12-03\t店A\t50,000\n2026-12-08,店B,8420\nbad line', 'c1');
    expect(items.length).toBe(2);
    expect(items[0].amountYen).toBe(50_000);
  });
});
