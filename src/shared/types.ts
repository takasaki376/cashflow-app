export type ISODate = string; // YYYY-MM-DD
export type TransactionKind = 'income' | 'expense' | 'transfer' | 'adjustment';
export type TransactionStatus = 'estimate' | 'forecast' | 'confirmed' | 'actual' | 'cancelled';
export type BusinessDayAdjustment = 'none' | 'previous' | 'next';

export interface Account {
  id: string;
  name: string;
  displayOrder: number;
  baseDate: ISODate; // balance at end of this day
  baseBalanceYen: number;
  minimumBalanceYen: number;
  isActive: boolean;
}

export interface Transaction {
  id: string;
  kind: TransactionKind;
  scheduledDate: ISODate;
  nominalDate?: ISODate;
  accountId?: string; // income / expense / adjustment
  fromAccountId?: string; // transfer
  toAccountId?: string; // transfer
  amountYen: number; // positive except adjustment (signed)
  name: string;
  categoryId?: string;
  note?: string;
  status: TransactionStatus;
  recurrenceRuleId?: string;
  occurrenceIndex?: number;
  isOverridden?: boolean;
  source?: string;
  deletedAt?: string | null;
}

export interface RecurrenceRule {
  id: string;
  name: string;
  kind: Exclude<TransactionKind, 'adjustment'>;
  accountId?: string;
  fromAccountId?: string;
  toAccountId?: string;
  categoryId?: string;
  intervalMonths: number;
  dayOfMonth: number; // 1-31, ignored when isMonthEnd
  isMonthEnd?: boolean;
  startDate: ISODate;
  endDate?: ISODate;
  maxOccurrences?: number;
  businessDayAdjustment: BusinessDayAdjustment;
  defaultStatus: Extract<TransactionStatus, 'estimate' | 'forecast' | 'confirmed'>;
  isActive: boolean;
  /** Amount history: applicable from a date. Latest entry <= occurrence wins. */
  amounts: { effectiveFrom: ISODate; amountYen: number }[];
}

export type HolidayRuleType = 'fixed' | 'nth_weekday' | 'last_weekday' | 'specific_date';
export interface HolidayRule {
  id?: string;
  name: string;
  ruleType: HolidayRuleType;
  month?: number;
  day?: number;
  weekday?: number; // 0=Sunday
  nth?: number;
  specificDate?: ISODate;
  validFromYear?: number;
  validToYear?: number;
  isActive?: boolean;
}
export interface HolidayException {
  id?: string;
  date: ISODate;
  exceptionType: 'add_holiday' | 'make_business_day';
  name?: string;
}

export interface Card {
  id: string;
  name: string;
  paymentAccountId: string;
  closingDay: number; // 1-31, clamped to month end
  paymentDay: number; // 1-31, clamped to month end
  /** Months from the closing month to the payment month (1 = next month). */
  paymentMonthOffset: number;
  businessDayAdjustment: BusinessDayAdjustment;
  /**
   * 利用予定額 entered per card. This is the source of truth for cycle
   * planning (copied to each cycle's planned_yen); the linked recurrence
   * rule's amount is only the initial payment forecast and amount revisions
   * of the rule do not overwrite it.
   */
  defaultPlannedYen: number;
  /** Recurrence rule generating this card's payment rows, if linked. */
  recurrenceRuleId?: string;
  isActive: boolean;
}

export interface CardBillingCycle {
  id: string;
  cardId: string;
  periodStart: ISODate;
  periodEnd: ISODate; // closing date
  paymentDate: ISODate; // business-day adjusted payment date
  paymentNominalDate: ISODate; // nominal payment date (matches the rule row)
  plannedYen: number; // 利用予定額 for this cycle
  confirmedYen?: number;
  status: 'open' | 'closed' | 'confirmed' | 'paid';
  paymentTransactionId?: string;
}
