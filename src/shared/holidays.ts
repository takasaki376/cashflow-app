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
      // e.g. Feb 29 only occurs in leap years.
      if ((rule.day ?? 0) > lastDayOfMonth(year, rule.month ?? 1)) return null;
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

export type HolidayKind = 'rule' | 'equinox' | 'substitute' | 'citizens' | 'bank' | 'exception';
export interface HolidayEntry {
  date: ISODate;
  name: string;
  kind: HolidayKind;
}

/**
 * Named holiday list for a year: rules + equinoxes + substitute holidays
 * (振替休日) + citizens' holidays (国民の休日) + bank holidays Dec 31-Jan 3
 * + explicit exceptions. This is the final form used for business-day
 * judgement; the maintenance screen preview shows exactly this list.
 */
export function holidayListForYear(
  year: number,
  rules: HolidayRule[] = JAPAN_HOLIDAY_RULES,
  exceptions: HolidayException[] = [],
  includeEquinox = true,
): HolidayEntry[] {
  const map = new Map<ISODate, HolidayEntry>();
  const add = (date: ISODate, name: string, kind: HolidayKind) => {
    const existing = map.get(date);
    if (existing) {
      if (!existing.name.split('・').includes(name)) existing.name += `・${name}`;
    } else {
      map.set(date, { date, name, kind });
    }
  };
  for (const rule of rules) {
    const d = ruleDateForYear(rule, year);
    if (d) add(d, rule.name, 'rule');
  }
  if (includeEquinox) {
    add(equinoxDay(year, 'spring'), '春分の日', 'equinox');
    add(equinoxDay(year, 'autumn'), '秋分の日', 'equinox');
  }
  // Substitute holidays: a holiday on Sunday moves to the next non-holiday weekday.
  for (const d of [...map.keys()].sort()) {
    if (weekday(d) === 0) {
      let next = addDays(d, 1);
      while (map.has(next) || weekday(next) === 0) next = addDays(next, 1);
      if (next.startsWith(String(year))) add(next, '振替休日', 'substitute');
    }
  }
  // Citizens' holidays: a weekday sandwiched between two holidays.
  for (let m = 1; m <= 12; m++) {
    for (let day = 1; day <= lastDayOfMonth(year, m); day++) {
      const d = `${year}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const wd = weekday(d);
      if (wd !== 0 && wd !== 6 && !map.has(d) && map.has(addDays(d, -1)) && map.has(addDays(d, 1))) {
        add(d, '国民の休日', 'citizens');
      }
    }
  }
  // Bank holidays: Dec 31 - Jan 3 (added last so they do not create
  // substitute holidays of their own).
  add(`${year}-01-02`, '銀行休業日', 'bank');
  add(`${year}-01-03`, '銀行休業日', 'bank');
  add(`${year}-12-31`, '銀行休業日', 'bank');
  for (const ex of exceptions) {
    if (!ex.date.startsWith(String(year))) continue;
    if (ex.exceptionType === 'add_holiday') add(ex.date, ex.name?.trim() || '追加休日', 'exception');
    else map.delete(ex.date);
  }
  return [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** Holiday date set for a year (see holidayListForYear). */
export function holidaySetForYear(
  year: number,
  rules: HolidayRule[] = JAPAN_HOLIDAY_RULES,
  exceptions: HolidayException[] = [],
  includeEquinox = true,
): Set<ISODate> {
  return new Set(holidayListForYear(year, rules, exceptions, includeEquinox).map((h) => h.date));
}

export const WEEKDAY_NAMES = ['日', '月', '火', '水', '木', '金', '土'] as const;

/** Human-readable rule condition, e.g. 毎年1月1日 / 1月の第2月曜日. */
export function describeHolidayRule(rule: HolidayRule): string {
  let base: string;
  switch (rule.ruleType) {
    case 'fixed':
      base = `毎年${rule.month}月${rule.day}日`;
      break;
    case 'nth_weekday':
      base = `${rule.month}月の第${rule.nth}${WEEKDAY_NAMES[rule.weekday ?? 0]}曜日`;
      break;
    case 'last_weekday':
      base = `${rule.month}月の最終${WEEKDAY_NAMES[rule.weekday ?? 0]}曜日`;
      break;
    case 'specific_date':
      base = `特定日 ${rule.specificDate ?? ''}`;
      break;
  }
  if (rule.validFromYear || rule.validToYear) {
    base += `（${rule.validFromYear ?? ''}年〜${rule.validToYear ?? ''}年）`;
  }
  return base;
}

const isIntIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

export function isRealDate(value: unknown): value is ISODate {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  return m >= 1 && m <= 12 && d >= 1 && d <= lastDayOfMonth(y, m);
}

/**
 * Validate a user-registered holiday rule. Returns a Japanese error
 * message, or null when valid. Used by both the API and the screen so
 * the two sides never disagree.
 */
export function validateHolidayRule(rule: Partial<HolidayRule>): string | null {
  if (!rule.name?.trim()) return '名前を入力してください。';
  const types = ['fixed', 'nth_weekday', 'last_weekday', 'specific_date'];
  if (!rule.ruleType || !types.includes(rule.ruleType)) return '種別を選択してください。';
  if (rule.ruleType === 'specific_date') {
    if (!isRealDate(rule.specificDate)) return '特定日は実在する日付を入力してください。';
  } else {
    if (!isIntIn(rule.month, 1, 12)) return '月は1〜12で入力してください。';
    if (rule.ruleType === 'fixed') {
      // Leap-year month length, so Feb 29 is allowed (leap years only).
      if (!isIntIn(rule.day, 1, lastDayOfMonth(2028, rule.month))) {
        return `${rule.month}月${rule.day ?? ''}日は存在しない日付です。`;
      }
    } else {
      if (!isIntIn(rule.weekday, 0, 6)) return '曜日を選択してください。';
      if (rule.ruleType === 'nth_weekday' && !isIntIn(rule.nth, 1, 5)) {
        return '第○は1〜5で入力してください。';
      }
    }
  }
  for (const [label, v] of [['有効期間（From年）', rule.validFromYear], ['有効期間（To年）', rule.validToYear]] as const) {
    if (v !== undefined && v !== null && !isIntIn(v, 1900, 2200)) {
      return `${label}は1900〜2200の年で入力してください。`;
    }
  }
  if (rule.validFromYear && rule.validToYear && rule.validFromYear > rule.validToYear) {
    return '有効期間はFrom年がTo年以前になるよう入力してください。';
  }
  if (rule.ruleType === 'specific_date' && isRealDate(rule.specificDate)) {
    const y = Number(rule.specificDate.slice(0, 4));
    if ((rule.validFromYear && y < rule.validFromYear) || (rule.validToYear && y > rule.validToYear)) {
      return '特定日が有効期間の外にあります。有効期間を見直してください。';
    }
  }
  return null;
}

/** Validate a holiday exception. Returns a Japanese error message or null. */
export function validateHolidayException(ex: Partial<HolidayException>): string | null {
  if (!isRealDate(ex.date)) return '日付は実在する日付を入力してください。';
  if (ex.exceptionType !== 'add_holiday' && ex.exceptionType !== 'make_business_day') {
    return '種別を選択してください。';
  }
  return null;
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
