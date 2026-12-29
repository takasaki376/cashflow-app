import { addMonthsToYm } from './dates';

export interface RateChange { fromYm: string; annualRatePercent: number }
export interface Prepayment { ym: string; amountYen: number }
export interface LoanParams {
  monthlyPrincipalYen: number;
  bonusPrincipalYen: number;
  /** First monthly payment, YYYY-MM */
  startYm: string;
  termYears: number;
  /** Months (1-12) in which the bonus portion is paid, e.g. [1, 7] */
  bonusMonths: number[];
  /** Sorted by fromYm; the rate in effect for a payment month applies. */
  rates: RateChange[];
}
export interface LoanRow {
  ym: string;
  annualRatePercent: number;
  monthlyPaymentYen: number;
  bonusPaymentYen: number;
  interestYen: number;
  principalYen: number;
  prepaymentYen: number;
  balanceYen: number;
}
export interface LoanResult {
  rows: LoanRow[];
  totalInterestYen: number;
  totalPaymentYen: number;
  endYm: string;
  monthlyPaymentYen: number;
  bonusPaymentYen: number;
}

const annuity = (balance: number, periodRate: number, periods: number): number => {
  if (balance <= 0 || periods <= 0) return 0;
  if (periodRate === 0) return balance / periods;
  return (balance * periodRate) / (1 - Math.pow(1 + periodRate, -periods));
};

/**
 * Amortization with a monthly portion and a bonus (semiannual) portion.
 * Interest accrues monthly on each portion. When the rate changes, both
 * payment amounts are recalculated over the remaining scheduled term
 * (no 5-year rule). Prepayments shorten the term: payment amounts stay,
 * the loan ends earlier. A prepayment is applied to both portions in
 * proportion to their balances.
 */
export function simulateLoan(params: LoanParams, prepayments: Prepayment[] = []): LoanResult {
  const totalMonths = params.termYears * 12;
  const bonusPerYear = params.bonusMonths.length;
  const totalBonusPayments = params.termYears * bonusPerYear;
  const rates = [...params.rates].sort((a, b) => a.fromYm.localeCompare(b.fromYm));
  const rateFor = (ym: string): number => {
    let rate = rates[0]?.annualRatePercent ?? 0;
    for (const r of rates) if (r.fromYm <= ym) rate = r.annualRatePercent;
    return rate;
  };
  const prepayByYm = new Map<string, number>();
  for (const p of prepayments) prepayByYm.set(p.ym, (prepayByYm.get(p.ym) ?? 0) + p.amountYen);

  let monthlyBalance = params.monthlyPrincipalYen;
  let bonusBalance = params.bonusPrincipalYen;
  let monthlyPayment = 0;
  let bonusPayment = 0;
  let currentRate: number | null = null;
  let bonusPaymentsMade = 0;
  const rows: LoanRow[] = [];
  let totalInterest = 0;
  let totalPayment = 0;

  for (let i = 0; monthlyBalance > 0.5 || bonusBalance > 0.5; i++) {
    if (i > totalMonths + 600) break; // safety
    const ym = addMonthsToYm(params.startYm, i);
    const month = Number(ym.slice(5, 7));
    const annualRate = rateFor(ym);
    const monthlyRate = annualRate / 100 / 12;
    const isBonusMonth = params.bonusMonths.includes(month) && bonusBalance > 0.5;

    if (annualRate !== currentRate) {
      currentRate = annualRate;
      const remainingMonths = Math.max(1, totalMonths - i);
      monthlyPayment = annuity(monthlyBalance, monthlyRate, remainingMonths);
      const remainingBonus = Math.max(1, totalBonusPayments - bonusPaymentsMade);
      const periodRate = Math.pow(1 + monthlyRate, 12 / Math.max(1, bonusPerYear)) - 1;
      bonusPayment = annuity(bonusBalance, periodRate, remainingBonus);
    }

    const monthlyInterest = monthlyBalance * monthlyRate;
    const bonusInterest = bonusBalance * monthlyRate;
    let monthlyPay = 0;
    let bonusPay = 0;
    let principal = 0;

    if (monthlyBalance > 0.5) {
      monthlyPay = Math.min(monthlyPayment, monthlyBalance + monthlyInterest);
      const p = monthlyPay - monthlyInterest;
      monthlyBalance -= p;
      principal += p;
    }
    if (isBonusMonth) {
      // Bonus interest accrued since the previous bonus payment is part of
      // this payment; monthly accrual above already reflects it via the
      // balance path, so charge this month's interest plus principal.
      bonusPay = Math.min(bonusPayment, bonusBalance + bonusInterest);
      const p = bonusPay - bonusInterest;
      bonusBalance -= p;
      principal += p;
      bonusPaymentsMade++;
    } else if (bonusBalance > 0.5) {
      // Interest accrues onto the bonus portion between bonus payments.
      bonusBalance += bonusInterest;
    }

    let prepay = 0;
    const requested = prepayByYm.get(ym) ?? 0;
    const totalBalance = monthlyBalance + bonusBalance;
    if (requested > 0 && totalBalance > 0.5) {
      prepay = Math.min(requested, totalBalance);
      const monthlyShare = totalBalance > 0 ? monthlyBalance / totalBalance : 0;
      monthlyBalance -= prepay * monthlyShare;
      bonusBalance -= prepay * (1 - monthlyShare);
      principal += prepay;
    }

    const interest = monthlyInterest + bonusInterest;
    totalInterest += interest;
    totalPayment += monthlyPay + bonusPay + prepay;
    rows.push({
      ym,
      annualRatePercent: annualRate,
      monthlyPaymentYen: Math.round(monthlyPay),
      bonusPaymentYen: Math.round(bonusPay),
      interestYen: Math.round(interest),
      principalYen: Math.round(principal),
      prepaymentYen: Math.round(prepay),
      balanceYen: Math.round(Math.max(0, monthlyBalance + bonusBalance)),
    });
  }

  return {
    rows,
    totalInterestYen: Math.round(totalInterest),
    totalPaymentYen: Math.round(totalPayment),
    endYm: rows.length ? rows[rows.length - 1].ym : params.startYm,
    monthlyPaymentYen: Math.round(monthlyPayment),
    bonusPaymentYen: Math.round(bonusPayment),
  };
}

export function monthsBetweenYm(fromYm: string, toYm: string): number {
  const [fy, fm] = fromYm.split('-').map(Number);
  const [ty, tm] = toYm.split('-').map(Number);
  return (ty - fy) * 12 + (tm - fm);
}
