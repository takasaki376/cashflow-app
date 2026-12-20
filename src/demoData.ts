import type { Account, CardUsageItem, Transaction } from './shared';

/** Fictional demo data shown when the API is not reachable. */
export const demoAccounts: Account[] = [
  { id: 'demo-a', name: 'デモ銀行A', displayOrder: 1, baseDate: '2026-12-20', baseBalanceYen: 842300, minimumBalanceYen: 100000, isActive: true },
  { id: 'demo-b', name: 'デモ銀行B', displayOrder: 2, baseDate: '2026-12-20', baseBalanceYen: 391200, minimumBalanceYen: 50000, isActive: true },
  { id: 'demo-c', name: 'デモ銀行C', displayOrder: 3, baseDate: '2026-12-20', baseBalanceYen: 1254800, minimumBalanceYen: 0, isActive: true },
  { id: 'demo-d', name: 'デモ銀行D', displayOrder: 4, baseDate: '2026-12-20', baseBalanceYen: 268900, minimumBalanceYen: 0, isActive: true },
];

function monthly(kind: Transaction['kind'], accountId: string, name: string, day: number, amount: number, status: Transaction['status'] = 'forecast'): Transaction[] {
  const rows: Transaction[] = [];
  for (let i = 0; i < 36; i++) {
    const base = new Date(Date.UTC(2026, 11 + i, 1));
    const ym = base.toISOString().slice(0, 7);
    rows.push({
      id: `demo-${name}-${i}`, kind, accountId, name, amountYen: amount, status,
      scheduledDate: `${ym}-${String(day).padStart(2, '0')}`,
      nominalDate: `${ym}-${String(day).padStart(2, '0')}`,
      recurrenceRuleId: `demo-rule-${name}`, occurrenceIndex: i + 1,
    });
  }
  return rows;
}

export const demoTransactions: Transaction[] = [
  ...monthly('income', 'demo-c', '給与', 25, 300000),
  ...monthly('expense', 'demo-a', 'カード支払い', 27, 120000),
  ...monthly('expense', 'demo-b', '住宅ローン', 27, 118000),
  ...monthly('income', 'demo-c', '副業収入', 5, 142000, 'estimate'),
];

export const demoCard = {
  id: 'demo-card', name: 'デモカード', paymentAccountId: 'demo-a',
  plannedYen: 120000, paymentDate: '2027-01-27',
};
export const demoUsage: CardUsageItem[] = [
  { id: 'u1', cycleId: 'demo-cycle', usedDate: '2026-12-03', merchant: '家電量販店', amountYen: 50000 },
  { id: 'u2', cycleId: 'demo-cycle', usedDate: '2026-12-08', merchant: 'スーパー', amountYen: 8420 },
  { id: 'u3', cycleId: 'demo-cycle', usedDate: '2026-12-11', merchant: 'オンラインストア', amountYen: 12600 },
  { id: 'u4', cycleId: 'demo-cycle', usedDate: '2026-12-15', merchant: '交通・移動', amountYen: 4980 },
  { id: 'u5', cycleId: 'demo-cycle', usedDate: '2026-12-18', merchant: '書籍・講座', amountYen: 4000 },
];

export interface DemoNotification { id: string; title: string; body: string; createdAt: string; isRead: boolean }
export const demoNotifications: DemoNotification[] = [
  { id: 'n1', title: '最低残高の警告', body: '2027年3月2日にデモ銀行Bが最低残高を下回る見込みです。不足額は約42,000円です。', createdAt: '2026-12-20 09:00', isRead: false },
  { id: 'n2', title: 'カード利用が予定に接近', body: '今月のカード利用が利用予定金額の67%に達しました。使える残りは40,000円です。', createdAt: '2026-12-19 21:30', isRead: false },
  { id: 'n3', title: '残高照合のお知らせ', body: '月1回の残高照合が未実施です。実際の残高を入力してください。', createdAt: '2026-12-18 09:00', isRead: false },
  { id: 'n4', title: '定期予定を補充', body: '36か月先までの定期予定を補充しました。', createdAt: '2026-12-01 07:00', isRead: true },
];

export const demoReferenceItems = [
  { id: 'ref1', kind: 'tax', title: '住民税（目安）', expectedDate: '2027-01-31', amountYen: 86000, converted: false },
  { id: 'ref2', kind: 'employee_stock', title: '持株会 累計想定', expectedDate: undefined, amountYen: 420000, converted: false },
  { id: 'ref3', kind: 'memo', title: '車検（概算）', expectedDate: '2027-06-15', amountYen: 120000, converted: false },
];
