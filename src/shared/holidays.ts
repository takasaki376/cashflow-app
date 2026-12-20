import type { BusinessDayAdjustment, HolidayException, HolidayRule, ISODate } from './types';
import { addDays, formatDate, lastDayOfMonth, parseDate, weekday } from './dates';

/** Current Japanese national holidays as rules (validity years included). */
export const JAPAN_HOLIDAY_RULES: HolidayRule[] = [
  { name: '元日', ruleType: 'fixed', month: 1, day: 1 },
  { name: '成人の日', ruleType: 'nth_weekday', month: 1, weekday: 1, nth: 2 },
  { name: '建国記念の日', ruleType: 'fixed', month: 2, day: 11 },
  { name: '天皇誕生日', ruleType: 'fixed', month: 2, day: 23, validFromYear: 2020 },
  { name: '昭和の日', ruleType: 'fixed', month: 4, day: 29 },
  { name: '憲法記念日', ruleType: 'fixed', month: 5, day: 3 },
  { name: 'みどりの日', ruleType: 'fixed', month: 5, day: 4 },
  { name: 'こどもの日', ruleType: 'fixed', month: 5, day: 5 },
  { name: '海の日', ruleType: 'nth_weekday', month: 7, weekday: 1, nth: 3 },
  { name: '山の日', ruleType: 'fixed', month: 8, day: 11, validFromYear: 2016 },
  { name: '敬老の日', ruleType: 'nth_weekday', month: 9, weekday: 1, nth: 3 },
  { name: 'スポーツの日', ruleType: 'nth_weekday', month: 10, weekday: 1, nth: 2 },
  { name: '文化の日', ruleType: 'fixed', month: 11, day: 3 },
  { name: '勤労感謝の日', ruleType: 'fixed', month: 11, day: 23 },
];

/** Approximate equinox days (standard formula, valid 1980-2099). */
export function equinoxDay(year: number, season: 'spring' | 'autumn'): ISODate {
  const base = season === 'spring' ? 20.8431 : 23.2488;
  const day = Math.floor(base + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
  return `${year}-${season === 'spring' ? '03' : '09'}-${String(day).padStart(2, '0')}`;
}

function ruleDateForYear(rule: HolidayRule, year: number): ISODate | null {
  if (rule.isActive === false) return null;
  if (rule.validFromYear && year < rule.validFromYear) return null;
  if (rule.validToYear && year > rule.validToYear) return null;
  switch (rule.ruleType) {
    case 'fixed':
      return `${year}-${String(rule.month).padStart(2, '0')}-${String(rule.day).padStart(2, '0')}`;
    case 'specific_date':
      return rule.specificDate && rule.specificDate.startsWith(String(year)) ? rule.specificDate : null;
    case 'nth_weekday': {
      const first = new Date(Date.UTC(year, (rule.month ?? 1) - 1, 1));
      const offset = ((rule.weekday ?? 0) - first.getUTCDay() + 7) % 7;
      const day = 1 + offset + ((rule.nth ?? 1) - 1) * 7;
      if (day > lastDayOfMonth(year, rule.month ?? 1)) return null;
      return formatDate(new Date(Date.UTC(year, (rule.month ?? 1) - 1, day)));
    }
    case 'last_weekday': {
      const last = lastDayOfMonth(year, rule.month ?? 1);
      const d = new Date(Date.UTC(year, (rule.month ?? 1) - 1, last));
      const offset = (d.getUTCDay() - (rule.weekday ?? 0) + 7) % 7;
      return formatDate(new Date(Date.UTC(year, (rule.month ?? 1) - 1, last - offset)));
    }
  }
}

/**
 * Holiday set for a year: rules + equinoxes + substitute holidays
 * (振替休日) + citizens' holidays (国民の休日) + bank holidays Dec 31-Jan 3
 * + explicit exceptions.
 */
export function holidaySetForYear(
  year: number,
  rules: HolidayRule[] = JAPAN_HOLIDAY_RULES,
  exceptions: HolidayException[] = [],
  includeEquinox = true,
): Set<ISODate> {
  const set = new Set<ISODate>();
  for (const rule of rules) {
    const d = ruleDateForYear(rule, year);
    if (d) set.add(d);
  }
  if (includeEquinox) {
    set.add(equinoxDay(year, 'spring'));
    set.add(equinoxDay(year, 'autumn'));
  }
  // Substitute holidays: a holiday on Sunday moves to the next non-holiday weekday.
  for (const d of [...set].sort()) {
    if (weekday(d) === 0) {
      let next = addDays(d, 1);
      while (set.has(next) || weekday(next) === 0) next = addDays(next, 1);
      if (next.startsWith(String(year))) set.add(next);
    }
  }
  // Citizens' holidays: a weekday sandwiched between two holidays.
  for (let m = 1; m <= 12; m++) {
    for (let day = 1; day <= lastDayOfMonth(year, m); day++) {
      const d = `${year}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const wd = weekday(d);
      if (wd !== 0 && wd !== 6 && !set.has(d) && set.has(addDays(d, -1)) && set.has(addDays(d, 1))) {
        set.add(d);
      }
    }
  }
  // Bank holidays: Dec 31 - Jan 3 (added last so they do not create
  // substitute holidays of their own).
  set.add(`${year}-01-02`);
  set.add(`${year}-01-03`);
  set.add(`${year}-12-31`);
  for (const ex of exceptions) {
    if (!ex.date.startsWith(String(year))) continue;
    if (ex.exceptionType === 'add_holiday') set.add(ex.date);
    else set.delete(ex.date);
  }
  return set;
}

export class BusinessCalendar {
  private cache = new Map<number, Set<ISODate>>();
  constructor(
    private rules: HolidayRule[] = JAPAN_HOLIDAY_RULES,
    private exceptions: HolidayException[] = [],
  ) {}
  isHoliday(date: ISODate): boolean {
    const year = Number(date.slice(0, 4));
    if (!this.cache.has(year)) this.cache.set(year, holidaySetForYear(year, this.rules, this.exceptions));
    return this.cache.get(year)!.has(date);
  }
  isBusinessDay(date: ISODate): boolean {
    const wd = weekday(date);
    return wd !== 0 && wd !== 6 && !this.isHoliday(date);
  }
  adjust(date: ISODate, mode: BusinessDayAdjustment): ISODate {
    if (mode === 'none' || this.isBusinessDay(date)) return date;
    const step = mode === 'previous' ? -1 : 1;
    let d = date;
    do {
      d = addDays(d, step);
    } while (!this.isBusinessDay(d));
    return d;
  }
}
export { parseDate };
