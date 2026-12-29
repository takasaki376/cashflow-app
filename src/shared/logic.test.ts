import { describe, expect, it } from 'vitest';
import { balanceOn, dailyBalances, expandMovements, findShortage, hasNegativeBalance, monthlySummaries, negativeMonths } from './balance';
import { todayTokyo } from './dates';
import { simulateLoan } from './loan';
import {
  BusinessCalendar, JAPAN_HOLIDAY_RULES, describeHolidayRule, equinoxDay, holidayListForYear,
  holidaySetForYear, validateHolidayException, validateHolidayRule,
} from './holidays';
import { generateOccurrences, isSameRecurrenceRule, planRegeneration, previewAmountRevision, previewTermination, reviseTransactionAmounts, terminateTransactions } from './recurrence';
import { cycleDatesFor, isCardTerminated, parseUsageText, paymentNominalDateFor, plannedYenForCycle, previewBulkImport, summarizeCycle } from './card';
import { taxChargesForPeriod, taxPaymentDate } from './tax';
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
    // Monthly income/expense exclude transfers (all-accounts view).
    const monthly = monthlySummaries([a, b], txs, '2026-12', 1);
    expect(monthly[0].incomeYen).toBe(0);
    expect(monthly[0].expenseYen).toBe(0);
    expect(monthly[0].endBalanceYen).toBe(600_000);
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

  it('skips dismissed months and surfaces the next shortage month', () => {
    const a = account('a', 100_000, 50_000);
    const txs = [
      tx({ accountId: 'a', scheduledDate: '2027-01-10', amountYen: 80_000 }),
      tx({ kind: 'income', accountId: 'a', scheduledDate: '2027-02-01', amountYen: 200_000 }),
      tx({ accountId: 'a', scheduledDate: '2027-05-27', amountYen: 240_000 }),
    ];
    // Without dismissals the earliest breach (January) is reported.
    expect(findShortage(a, txs, '2027-12-31')?.firstBelowDate).toBe('2027-01-10');
    // Confirming January surfaces the May breach for the same account.
    const next = findShortage(a, txs, '2027-12-31', ['2027-01']);
    expect(next?.firstBelowDate).toBe('2027-05-27');
    expect(next?.shortageYen).toBe(70_000);
    // Confirming every breach month leaves no warning.
    expect(findShortage(a, txs, '2027-12-31', ['2027-01', '2027-05', '2027-06', '2027-07',
      '2027-08', '2027-09', '2027-10', '2027-11', '2027-12'])).toBeNull();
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
  it('lists named holidays including substitute, citizens and bank holidays', () => {
    const list = holidayListForYear(2027);
    const byDate = new Map(list.map((h) => [h.date, h]));
    expect(byDate.get('2027-01-01')).toMatchObject({ name: '元日', kind: 'rule' });
    expect(byDate.get('2027-03-22')).toMatchObject({ name: '振替休日', kind: 'substitute' });
    expect(byDate.get('2027-12-31')).toMatchObject({ name: '銀行休業日', kind: 'bank' });
    expect(byDate.get('2027-01-02')?.kind).toBe('bank');
    // Sorted, and identical to the date set used for business-day judgement.
    expect(list.map((h) => h.date)).toEqual([...holidaySetForYear(2027)].sort());
  });
  it('reflects user rules and exceptions in the named list', () => {
    const rules = [...JAPAN_HOLIDAY_RULES,
      { name: '会社休業日', ruleType: 'fixed' as const, month: 8, day: 13 },
      { name: '無効ルール', ruleType: 'fixed' as const, month: 8, day: 14, isActive: false }];
    const list = holidayListForYear(2027, rules, [
      { date: '2027-05-03', exceptionType: 'make_business_day' },
      { date: '2027-12-30', exceptionType: 'add_holiday', name: '臨時休業' },
    ]);
    const byDate = new Map(list.map((h) => [h.date, h]));
    expect(byDate.get('2027-08-13')?.name).toBe('会社休業日');
    expect(byDate.has('2027-08-14')).toBe(false);
    expect(byDate.has('2027-05-03')).toBe(false); // 憲法記念日を営業日に戻した
    expect(byDate.get('2027-12-30')).toMatchObject({ name: '臨時休業', kind: 'exception' });
  });
  it('describes rule conditions for the maintenance screen', () => {
    expect(describeHolidayRule(JAPAN_HOLIDAY_RULES[0])).toBe('毎年1月1日');
    expect(describeHolidayRule({ name: '成人の日', ruleType: 'nth_weekday', month: 1, weekday: 1, nth: 2 }))
      .toBe('1月の第2月曜日');
    expect(describeHolidayRule({ name: 'x', ruleType: 'last_weekday', month: 8, weekday: 5 }))
      .toBe('8月の最終金曜日');
    expect(describeHolidayRule({ name: '天皇誕生日', ruleType: 'fixed', month: 2, day: 23, validFromYear: 2020 }))
      .toBe('毎年2月23日（2020年〜年）');
  });
  it('validates holiday rules and exceptions', () => {
    expect(validateHolidayRule({ name: '会社休業日', ruleType: 'fixed', month: 8, day: 13 })).toBeNull();
    expect(validateHolidayRule({ name: 'x', ruleType: 'fixed', month: 2, day: 29 })).toBeNull(); // leap years only
    expect(validateHolidayRule({ name: 'x', ruleType: 'fixed', month: 4, day: 31 })).toContain('存在しない');
    expect(validateHolidayRule({ name: '', ruleType: 'fixed', month: 1, day: 1 })).toContain('名前');
    expect(validateHolidayRule({ name: 'x', ruleType: 'nth_weekday', month: 13, weekday: 1, nth: 2 })).toContain('月');
    expect(validateHolidayRule({ name: 'x', ruleType: 'nth_weekday', month: 1, weekday: 1, nth: 6 })).toContain('第○');
    expect(validateHolidayRule({ name: 'x', ruleType: 'specific_date', specificDate: '2027-02-30' })).toContain('実在');
    expect(validateHolidayRule({ name: 'x', ruleType: 'fixed', month: 7, day: 24, validFromYear: 2029, validToYear: 2028 }))
      .toContain('有効期間');
    expect(validateHolidayRule({ name: 'x', ruleType: 'specific_date', specificDate: '2028-07-24', validToYear: 2027 }))
      .toContain('有効期間の外');
    expect(validateHolidayException({ date: '2027-12-30', exceptionType: 'add_holiday' })).toBeNull();
    expect(validateHolidayException({ date: '2027-13-01', exceptionType: 'add_holiday' })).toContain('実在');
  });
  it('applies a Feb 29 fixed rule only in leap years', () => {
    const rules = [{ name: 'うるう日', ruleType: 'fixed' as const, month: 2, day: 29 }];
    expect(holidaySetForYear(2028, rules, [], false).has('2028-02-29')).toBe(true);
    expect([...holidaySetForYear(2027, rules, [], false)].some((d) => d.startsWith('2027-02'))).toBe(false);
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
  it('generates yearly occurrences for bonus payments', () => {
    const annual = { ...rule, intervalMonths: 12, dayOfMonth: 27, startDate: '2027-01-27' as const,
      businessDayAdjustment: 'next' as const };
    const occ = generateOccurrences(annual, '2029-12-31');
    expect(occ.map((o) => o.nominalDate)).toEqual(['2027-01-27', '2028-01-27', '2029-01-27']);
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

describe('amount revision (bulk overwrite of future rows)', () => {
  const rule: RecurrenceRule = {
    id: 'salary', name: '給与', kind: 'income', accountId: 'a', intervalMonths: 1, dayOfMonth: 25,
    startDate: '2026-12-25', businessDayAdjustment: 'previous', defaultStatus: 'forecast', isActive: true,
    amounts: [{ effectiveFrom: '2026-12-01', amountYen: 300_000 }],
  };
  const row = (nominalDate: string, partial: Partial<Transaction> = {}): Transaction => tx({
    id: `row-${nominalDate}`, kind: 'income', accountId: 'a', name: '給与',
    nominalDate, scheduledDate: nominalDate, amountYen: 300_000, recurrenceRuleId: 'salary', ...partial,
  });
  const rows = [
    row('2026-12-25'),                                   // past (before today and before effectiveFrom)
    row('2027-05-25'),                                   // future, before effectiveFrom
    row('2027-06-25'),                                   // first revised row
    row('2027-07-25', { isOverridden: true }),           // protected: override
    row('2027-08-25', { status: 'actual' }),             // protected: actual
    row('2027-09-25', { status: 'confirmed' }),          // protected: confirmed
    row('2027-10-25'),                                   // revised
    row('2027-11-25', { amountYen: 320_000 }),           // already the new amount
  ];

  it('previews only rows on/after effectiveFrom and protects past/actual/confirmed/overridden', () => {
    const preview = previewAmountRevision(rule, rows, '2027-06-01', 320_000, '2027-01-01');
    expect(preview.changes.map((c) => c.nominalDate)).toEqual(['2027-06-25', '2027-10-25']);
    expect(preview.changes[0]).toMatchObject({ oldAmountYen: 300_000, newAmountYen: 320_000 });
    expect(preview.changedCount).toBe(2);
    expect(preview.protectedCount).toBe(3);
    expect(preview.protectedBreakdown).toEqual({ past: 0, actual: 1, confirmed: 1, overridden: 1 });
    expect(preview.unchangedCount).toBe(1);
  });

  it('counts past rows as protected when effectiveFrom is in the past', () => {
    const preview = previewAmountRevision(rule, rows, '2026-12-01', 320_000, '2027-01-01');
    expect(preview.protectedBreakdown.past).toBe(1);
    expect(preview.changes.map((c) => c.nominalDate)).toContain('2027-05-25');
  });

  it('keeps later amount entries winning over an earlier revision', () => {
    const withLater: RecurrenceRule = {
      ...rule,
      amounts: [...rule.amounts, { effectiveFrom: '2027-10-01', amountYen: 330_000 }],
    };
    const laterRows = [row('2027-06-25'), row('2027-10-25', { amountYen: 330_000 })];
    const preview = previewAmountRevision(withLater, laterRows, '2027-06-01', 320_000, '2027-01-01');
    expect(preview.changes.map((c) => c.nominalDate)).toEqual(['2027-06-25']);
    expect(preview.unchangedCount).toBe(1);
  });

  it('planRegeneration with fromDate leaves earlier future rows untouched', () => {
    const plan = planRegeneration(rows, '2027-01-01', '2027-06-01');
    expect(plan.recreate.map((t) => t.nominalDate)).toEqual(['2027-06-25', '2027-10-25', '2027-11-25']);
    expect(plan.protect.map((t) => t.nominalDate)).toContain('2027-05-25');
  });

  it('reviseTransactionAmounts overwrites only unprotected rows on/after effectiveFrom', () => {
    const result = reviseTransactionAmounts(rows, 'salary', '2027-06-01', 320_000, '2027-01-01');
    const byDate = new Map(result.transactions.map((t) => [t.nominalDate, t.amountYen]));
    expect(byDate.get('2026-12-25')).toBe(300_000);
    expect(byDate.get('2027-05-25')).toBe(300_000);
    expect(byDate.get('2027-06-25')).toBe(320_000);
    expect(byDate.get('2027-07-25')).toBe(300_000);
    expect(byDate.get('2027-08-25')).toBe(300_000);
    expect(byDate.get('2027-09-25')).toBe(300_000);
    expect(byDate.get('2027-10-25')).toBe(320_000);
    expect(result.changedCount).toBe(2);
    expect(result.protectedCount).toBe(3);
  });
});

describe('duplicate recurrence rule detection', () => {
  const rule = {
    id: 'r1', name: '給与', kind: 'income' as const, accountId: 'a1', intervalMonths: 1,
    dayOfMonth: 25, startDate: '2026-12-01', businessDayAdjustment: 'previous' as const,
    defaultStatus: 'forecast' as const, isActive: true,
    amounts: [{ effectiveFrom: '2026-12-01', amountYen: 300000 }],
  };
  it('identical rule (different id) is the same', () => {
    expect(isSameRecurrenceRule(rule, { ...rule, id: 'r2' })).toBe(true);
  });
  it('different amount or start date is not the same', () => {
    expect(isSameRecurrenceRule(rule, { ...rule, amounts: [{ effectiveFrom: '2026-12-01', amountYen: 310000 }] })).toBe(false);
    expect(isSameRecurrenceRule(rule, { ...rule, startDate: '2027-01-01' })).toBe(false);
  });
});

describe('termination (bulk delete of future rows)', () => {
  const rule: RecurrenceRule = {
    id: 'mortgage', name: '住宅ローン', kind: 'expense', accountId: 'a', intervalMonths: 1, dayOfMonth: 27,
    startDate: '2026-12-27', businessDayAdjustment: 'next', defaultStatus: 'forecast', isActive: true,
    amounts: [{ effectiveFrom: '2026-12-01', amountYen: 120_000 }],
  };
  const row = (nominalDate: string, partial: Partial<Transaction> = {}): Transaction => tx({
    id: `row-${nominalDate}`, kind: 'expense', accountId: 'a', name: '住宅ローン',
    nominalDate, scheduledDate: nominalDate, amountYen: 120_000, recurrenceRuleId: 'mortgage', ...partial,
  });
  const rows = [
    row('2026-12-27'),                                   // past (before today and before fromDate)
    row('2027-05-27'),                                   // future, before fromDate
    row('2027-06-27'),                                   // first deleted row
    row('2027-07-27', { isOverridden: true }),           // protected: override
    row('2027-08-27', { status: 'actual' }),             // protected: actual
    row('2027-09-27', { status: 'confirmed' }),          // protected: confirmed
    row('2027-10-27', { amountYen: 130_000 }),           // deleted, different amount
    row('2027-11-27'),                                   // last deleted row
    tx({ id: 'other', nominalDate: '2027-12-27', scheduledDate: '2027-12-27', recurrenceRuleId: 'other-rule' }),
  ];

  it('previews only rows on/after fromDate and protects past/actual/confirmed/overridden', () => {
    const preview = previewTermination('mortgage', rows, '2027-06-01', '2027-01-01');
    expect(preview.targets.map((t) => t.nominalDate)).toEqual(['2027-06-27', '2027-10-27', '2027-11-27']);
    expect(preview.deleteCount).toBe(3);
    expect(preview.totalAmountYen).toBe(370_000);
    expect(preview.firstNominalDate).toBe('2027-06-27');
    expect(preview.lastNominalDate).toBe('2027-11-27');
    expect(preview.endDate).toBe('2027-05-31');
    expect(preview.protectedCount).toBe(3);
    expect(preview.protectedBreakdown).toEqual({ past: 0, actual: 1, confirmed: 1, overridden: 1 });
  });

  it('counts past rows as protected when fromDate is in the past', () => {
    const preview = previewTermination('mortgage', rows, '2026-12-01', '2027-01-01');
    expect(preview.protectedBreakdown.past).toBe(1);
    expect(preview.targets.map((t) => t.nominalDate)).toContain('2027-05-27');
    expect(preview.targets.map((t) => t.nominalDate)).not.toContain('2026-12-27');
  });

  it('terminateTransactions removes only unprotected rows on/after fromDate', () => {
    const result = terminateTransactions(rows, 'mortgage', '2027-06-01', '2027-01-01');
    const remaining = result.transactions.map((t) => t.nominalDate);
    expect(remaining).toEqual([
      '2026-12-27', '2027-05-27', '2027-07-27', '2027-08-27', '2027-09-27', '2027-12-27',
    ]);
    expect(result.deletedCount).toBe(3);
    expect(result.totalAmountYen).toBe(370_000);
    expect(result.protectedCount).toBe(3);
  });

  it('generates nothing on/after fromDate once endDate is the day before it', () => {
    const terminated: RecurrenceRule = { ...rule, endDate: '2027-05-31' };
    const occ = generateOccurrences(terminated, '2029-12-31');
    expect(occ.map((o) => o.nominalDate)).toEqual([
      '2026-12-27', '2027-01-27', '2027-02-27', '2027-03-27', '2027-04-27', '2027-05-27',
    ]);
    // Regeneration after termination recreates only the pre-termination rows,
    // so deleted future rows cannot come back via cron top-up or regeneration.
    const plan = planRegeneration(
      terminateTransactions(rows, 'mortgage', '2027-06-01', '2027-01-01').transactions
        .filter((t) => t.recurrenceRuleId === 'mortgage'),
      '2027-01-01',
    );
    expect(plan.recreate.map((t) => t.nominalDate)).toEqual(['2027-05-27']);
  });
});

describe('card billing cycles (multiple cards, per-card planned amount)', () => {
  it('computes usage period and nominal payment date from closing day and offset', () => {
    const terms = { closingDay: 15, paymentDay: 27, paymentMonthOffset: 1 };
    // Used after the closing day: belongs to the cycle closing next month.
    expect(cycleDatesFor(terms, '2026-12-20')).toEqual({
      periodStart: '2026-12-16', periodEnd: '2027-01-15', paymentNominalDate: '2027-02-27',
    });
    // Used on/before the closing day: closes this month, paid next month.
    expect(cycleDatesFor(terms, '2026-12-15')).toEqual({
      periodStart: '2026-11-16', periodEnd: '2026-12-15', paymentNominalDate: '2027-01-27',
    });
    // 翌々月払い (offset 2).
    expect(cycleDatesFor({ ...terms, paymentMonthOffset: 2 }, '2026-12-10').paymentNominalDate)
      .toBe('2027-02-27');
    expect(paymentNominalDateFor(terms, '2026-12-15')).toBe('2027-01-27');
  });
  it('clamps closing and payment days to month end', () => {
    const terms = { closingDay: 31, paymentDay: 31, paymentMonthOffset: 1 };
    expect(cycleDatesFor(terms, '2027-02-10')).toEqual({
      periodStart: '2027-02-01', periodEnd: '2027-02-28', paymentNominalDate: '2027-03-31',
    });
    expect(cycleDatesFor(terms, '2027-01-31').periodEnd).toBe('2027-01-31');
    expect(cycleDatesFor(terms, '2027-03-01')).toEqual({
      periodStart: '2027-03-01', periodEnd: '2027-03-31', paymentNominalDate: '2027-04-30',
    });
  });
  it('variable planned amount comes from the card', () => {
    expect(plannedYenForCycle({ defaultPlannedYen: 80_000 })).toBe(80_000);
    expect(plannedYenForCycle({ defaultPlannedYen: 150_000 })).toBe(150_000);
  });
  it('card is terminated only when the rule ends before the current payment', () => {
    const terms = { closingDay: 31, paymentDay: 27, paymentMonthOffset: 1 };
    // Dec 2026 usage pays 2027-01-27: termination from today hides the card,
    // termination after that payment keeps it current for now.
    expect(isCardTerminated(terms, '2026-12-20', '2026-12-21')).toBe(true);
    expect(isCardTerminated(terms, '2027-01-27', '2026-12-21')).toBe(false);
    expect(isCardTerminated(terms, '2027-05-31', '2026-12-21')).toBe(false);
    expect(isCardTerminated(terms, undefined, '2026-12-21')).toBe(false);
  });
  it('stacks recurring charges on the variable part (積み上げ方式)', () => {
    const charges = [
      { ruleId: 'nisa', name: 'NISA積立', date: '2026-12-10', forecastYen: 50_000 },
      { ruleId: 'sub', name: 'サブスク', date: '2026-12-15', forecastYen: 2_000 },
    ];
    // No actuals: planned total = variable 70,000 + recurring 52,000.
    expect(summarizeCycle(70_000, [], charges)).toMatchObject({
      plannedYen: 122_000, recurringPlannedYen: 52_000, paymentForecastYen: 122_000,
    });
    // Actual as variable: deducts from variable part only.
    const variable = summarizeCycle(70_000, [
      { cycleId: 'c', usedDate: '2026-12-05', merchant: '店', amountYen: 30_000, allocation: 'variable' as const },
    ], charges);
    expect(variable).toMatchObject({
      plannedYen: 122_000, remainingVariableYen: 40_000, remainingYen: 92_000,
    });
    // Actual as recurring: confirms NISA at 30,000 (reduced), so the
    // planned total drops by the 20,000 difference.
    const confirmed = summarizeCycle(70_000, [
      { cycleId: 'c', usedDate: '2026-12-10', merchant: '楽天証券', amountYen: 30_000,
        allocation: 'recurring' as const, recurrenceRuleId: 'nisa', occurrenceDate: '2026-12-10' },
    ], charges);
    expect(confirmed).toMatchObject({
      plannedYen: 102_000, recurringPlannedYen: 32_000, paymentForecastYen: 102_000,
      remainingVariableYen: 70_000,
    });
    expect(confirmed.recurringCharges[0].confirmedYen).toBe(30_000);
  });
  it('payment forecast stays at recorded amount when planned is lowered below it', () => {
    const summary = summarizeCycle(150_000, [
      { cycleId: 'c', usedDate: '2026-12-05', merchant: 'x', amountYen: 200_620 },
    ]);
    expect(summary.paymentForecastYen).toBe(200_620);
    expect(summary.remainingYen).toBe(-50_620);
  });
});

describe('todayTokyo', () => {
  it('uses the Japan date during JST early morning', () => {
    // 2027-01-01 00:30 JST = 2026-12-31 15:30 UTC
    expect(todayTokyo(new Date('2026-12-31T15:30:00Z'))).toBe('2027-01-01');
    expect(todayTokyo(new Date('2026-12-31T14:59:00Z'))).toBe('2026-12-31');
  });
});

describe('hasNegativeBalance', () => {
  it('is true only when some balance is below zero', () => {
    expect(hasNegativeBalance([1000, -1, 500])).toBe(true);
    expect(hasNegativeBalance([0, 1000])).toBe(false);
    expect(hasNegativeBalance([])).toBe(false);
  });
});

describe('negativeMonths', () => {
  it('flags a month where an account dips below zero mid-month', () => {
    const acc = [{ id: 'a', name: 'A', baseDate: '2026-12-31', baseBalanceYen: 1000, minimumBalanceYen: 0, displayOrder: 0, isActive: true }];
    const txs = [
      { id: 't1', kind: 'expense' as const, accountId: 'a', name: 'x', amountYen: 1500, scheduledDate: '2027-01-10', status: 'forecast' as const },
      { id: 't2', kind: 'income' as const, accountId: 'a', name: 'y', amountYen: 2000, scheduledDate: '2027-01-25', status: 'forecast' as const },
    ];
    expect([...negativeMonths(acc, txs, ['2027-01', '2027-02'])]).toEqual(['2027-01']);
  });
});

describe('simulateLoan', () => {
  const params = {
    monthlyPrincipalYen: 73000000, bonusPrincipalYen: 7000000, startYm: '2026-05',
    termYears: 35, bonusMonths: [1, 7],
    rates: [{ fromYm: '2026-05', annualRatePercent: 0.64 }, { fromYm: '2027-02', annualRatePercent: 1.34 }],
  };
  it('recalculates the payment when the rate changes and ends in 35 years', () => {
    const r = simulateLoan(params);
    expect(r.rows[0].monthlyPaymentYen).toBe(194048);
    expect(r.rows.find((x) => x.ym === '2027-02')?.monthlyPaymentYen).toBeGreaterThan(194048);
    expect(r.endYm).toBe('2061-04');
    expect(r.rows[r.rows.length - 1].balanceYen).toBe(0);
  });
  it('prepayment shortens the term and saves interest', () => {
    const base = simulateLoan(params);
    const pre = simulateLoan(params, [{ ym: '2027-06', amountYen: 1000000 }]);
    expect(pre.endYm < base.endYm).toBe(true);
    expect(base.totalInterestYen - pre.totalInterestYen).toBeGreaterThan(500000);
  });
});

describe('taxes', () => {
  it('maps fiscal year installments to payment months across the year boundary', () => {
    expect([1, 2, 3, 4].map((i) => taxPaymentDate('resident', 2026, i)))
      .toEqual(['2026-06-01', '2026-08-01', '2026-10-01', '2027-01-01']);
    expect([1, 2, 3, 4].map((i) => taxPaymentDate('property', 2026, i)))
      .toEqual(['2026-05-01', '2026-07-01', '2026-12-01', '2027-02-01']);
    expect([1, 2, 3].map((i) => taxPaymentDate('income', 2026, i)))
      .toEqual(['2026-07-01', '2026-10-01', '2027-03-01']);
    expect(taxPaymentDate('income', 2026, 4)).toBeNull();
  });

  it('stacks entered installments onto the selected card cycle only', () => {
    const settings = [{ kind: 'resident' as const, cardId: 'card1' }, { kind: 'income' as const }];
    const payments = [
      { kind: 'resident' as const, fiscalYear: 2026, installment: 4, amountYen: 50_000 },
      { kind: 'income' as const, fiscalYear: 2026, installment: 3, amountYen: 80_000 },
    ];
    // January 2027 cycle (closing Jan 31): resident FY2026 #4 lands here,
    // so it is debited in February. Income tax has no card: not stacked.
    const charges = taxChargesForPeriod(settings, payments, 'card1', '2027-01-01', '2027-01-31');
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ date: '2027-01-01', forecastYen: 50_000 });
    expect(charges[0].name).toContain('住民税');
    // Other card / other period: nothing. Unentered installments: nothing.
    expect(taxChargesForPeriod(settings, payments, 'card2', '2027-01-01', '2027-01-31')).toEqual([]);
    expect(taxChargesForPeriod(settings, payments, 'card1', '2027-02-01', '2027-02-28')).toEqual([]);
    expect(taxChargesForPeriod(settings, [], 'card1', '2026-01-01', '2027-12-31')).toEqual([]);
  });

  it('a payment-month charge is debited the following month', () => {
    const terms = { closingDay: 31, paymentDay: 27, paymentMonthOffset: 1 };
    const date = taxPaymentDate('property', 2026, 3)!; // 2026-12-01
    const cycle = cycleDatesFor(terms, date);
    expect(cycle.periodEnd).toBe('2026-12-31');
    expect(paymentNominalDateFor(terms, cycle.periodEnd)).toBe('2027-01-27');
  });
});
