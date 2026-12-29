import type { Account, ISODate, Transaction } from './types';
import { addMonthsToYm, eachDate, monthEnd, monthKey } from './dates';

export interface Movement { accountId: string; date: ISODate; amountYen: number; transactionId: string }

/** Expand transactions into signed per-account movements. Transfers net to zero overall. */
export function expandMovements(transactions: Transaction[]): Movement[] {
  const out: Movement[] = [];
  for (const t of transactions) {
    if (t.status === 'cancelled' || t.deletedAt) continue;
    if (t.kind === 'income' && t.accountId) out.push({ accountId: t.accountId, date: t.scheduledDate, amountYen: t.amountYen, transactionId: t.id });
    else if (t.kind === 'expense' && t.accountId) out.push({ accountId: t.accountId, date: t.scheduledDate, amountYen: -t.amountYen, transactionId: t.id });
    else if (t.kind === 'adjustment' && t.accountId) out.push({ accountId: t.accountId, date: t.scheduledDate, amountYen: t.amountYen, transactionId: t.id });
    else if (t.kind === 'transfer' && t.fromAccountId && t.toAccountId) {
      out.push({ accountId: t.fromAccountId, date: t.scheduledDate, amountYen: -t.amountYen, transactionId: t.id });
      out.push({ accountId: t.toAccountId, date: t.scheduledDate, amountYen: t.amountYen, transactionId: t.id });
    }
  }
  return out;
}

export interface DailyBalance { date: ISODate; changeYen: number; balanceYen: number }

/** End-of-day balances from the day after baseDate through `to`. */
export function dailyBalances(account: Account, transactions: Transaction[], to: ISODate): DailyBalance[] {
  const byDate = new Map<ISODate, number>();
  for (const m of expandMovements(transactions)) {
    if (m.accountId === account.id && m.date > account.baseDate) {
      byDate.set(m.date, (byDate.get(m.date) ?? 0) + m.amountYen);
    }
  }
  const rows: DailyBalance[] = [];
  let balance = account.baseBalanceYen;
  const start = nextDay(account.baseDate);
  if (start > to) return rows;
  for (const date of eachDate(start, to)) {
    const change = byDate.get(date) ?? 0;
    balance += change;
    rows.push({ date, changeYen: change, balanceYen: balance });
  }
  return rows;
}
const nextDay = (d: ISODate): ISODate => {
  const date = new Date(`${d}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
};

export function balanceOn(account: Account, transactions: Transaction[], date: ISODate): number {
  if (date <= account.baseDate) return account.baseBalanceYen;
  let balance = account.baseBalanceYen;
  for (const m of expandMovements(transactions)) {
    if (m.accountId === account.id && m.date > account.baseDate && m.date <= date) balance += m.amountYen;
  }
  return balance;
}

export interface MonthlySummary {
  ym: string;
  incomeYen: number;
  expenseYen: number; // positive number
  netYen: number;
  endBalanceYen: number; // all accounts, or single account if filtered
}

/**
 * Monthly aggregation derived from the same movements as daily balances,
 * so month-end values always agree with the daily series.
 */
export function monthlySummaries(
  accounts: Account[],
  transactions: Transaction[],
  fromYm: string,
  months: number,
  accountId?: string,
): MonthlySummary[] {
  const targets = accountId ? accounts.filter((a) => a.id === accountId) : accounts;
  // Transfers between own accounts are neither income nor expense in the
  // monthly (all-accounts) view; they only move money between accounts.
  // End balances still include them via balanceOn.
  const transferIds = new Set(transactions.filter((t) => t.kind === 'transfer').map((t) => t.id));
  const movements = expandMovements(transactions)
    .filter((m) => targets.some((a) => a.id === m.accountId) && !transferIds.has(m.transactionId));
  const rows: MonthlySummary[] = [];
  for (let i = 0; i < months; i++) {
    const ym = addMonthsToYm(fromYm, i);
    const inMonth = movements.filter((m) => monthKey(m.date) === ym);
    const income = inMonth.filter((m) => m.amountYen > 0).reduce((s, m) => s + m.amountYen, 0);
    const expense = 0 - inMonth.filter((m) => m.amountYen < 0).reduce((s, m) => s + m.amountYen, 0);
    const end = targets.reduce((s, a) => s + balanceOn(a, transactions, monthEnd(ym)), 0);
    rows.push({ ym, incomeYen: income, expenseYen: expense, netYen: income - expense, endBalanceYen: end });
  }
  return rows;
}

/** True when any account's end-of-day balance is below zero. */
export function hasNegativeBalance(balanceYenList: number[]): boolean {
  return balanceYenList.some((balanceYen) => balanceYen < 0);
}

/** Months (YYYY-MM) in which some account's end-of-day balance goes negative. */
export function negativeMonths(accounts: Account[], transactions: Transaction[], yms: string[]): Set<string> {
  const wanted = new Set(yms);
  const result = new Set<string>();
  if (yms.length === 0) return result;
  const last = monthEnd(yms[yms.length - 1]);
  for (const account of accounts) {
    if (account.baseBalanceYen < 0 && wanted.has(account.baseDate.slice(0, 7))) {
      result.add(account.baseDate.slice(0, 7));
    }
    for (const day of dailyBalances(account, transactions, last)) {
      const ym = day.date.slice(0, 7);
      if (day.balanceYen < 0 && wanted.has(ym)) result.add(ym);
    }
  }
  return result;
}

export interface Shortage { accountId: string; firstBelowDate: ISODate; balanceYen: number; shortageYen: number; lowestDate: ISODate; lowestBalanceYen: number }

/** Earliest minimum-balance breach outside the dismissed (confirmed) months. */
export function findShortage(
  account: Account,
  transactions: Transaction[],
  to: ISODate,
  dismissedYms: Iterable<string> = [],
): Shortage | null {
  const dismissed = new Set(dismissedYms);
  const daily = dailyBalances(account, transactions, to);
  let lowest: DailyBalance | null = null;
  let firstBelow: DailyBalance | null = null;
  for (const row of daily) {
    if (dismissed.has(row.date.slice(0, 7))) continue;
    if (!lowest || row.balanceYen < lowest.balanceYen) lowest = row;
    if (!firstBelow && row.balanceYen < account.minimumBalanceYen) firstBelow = row;
  }
  if (!firstBelow || !lowest) return null;
  return {
    accountId: account.id,
    firstBelowDate: firstBelow.date,
    balanceYen: firstBelow.balanceYen,
    shortageYen: account.minimumBalanceYen - firstBelow.balanceYen,
    lowestDate: lowest.date,
    lowestBalanceYen: lowest.balanceYen,
  };
}
