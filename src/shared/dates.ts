import type { ISODate } from './types';

export const parseDate = (d: ISODate): Date => {
  const [y, m, day] = d.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, day));
};
export const formatDate = (date: Date): ISODate => date.toISOString().slice(0, 10);
export const addDays = (d: ISODate, days: number): ISODate => {
  const date = parseDate(d);
  date.setUTCDate(date.getUTCDate() + days);
  return formatDate(date);
};
export const addMonths = (d: ISODate, months: number): ISODate => {
  const date = parseDate(d);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const last = lastDayOfMonth(date.getUTCFullYear(), date.getUTCMonth() + 1);
  date.setUTCDate(Math.min(day, last));
  return formatDate(date);
};
export const lastDayOfMonth = (year: number, month: number): number =>
  new Date(Date.UTC(year, month, 0)).getUTCDate();
export const monthKey = (d: ISODate): string => d.slice(0, 7);
export const monthStart = (ym: string): ISODate => `${ym}-01`;
export const monthEnd = (ym: string): ISODate => {
  const [y, m] = ym.split('-').map(Number);
  return `${ym}-${String(lastDayOfMonth(y, m)).padStart(2, '0')}`;
};
export const addMonthsToYm = (ym: string, months: number): string =>
  addMonths(`${ym}-01`, months).slice(0, 7);
export const weekday = (d: ISODate): number => parseDate(d).getUTCDay();
export const compareDate = (a: ISODate, b: ISODate): number => (a < b ? -1 : a > b ? 1 : 0);
export function* eachDate(from: ISODate, to: ISODate): Generator<ISODate> {
  for (let d = from; d <= to; d = addDays(d, 1)) yield d;
}
