import { useEffect, useMemo, useState } from 'react';
import {
  addMonths, addMonthsToYm, balanceOn, dailyBalances, expandMovements, findShortage, hasNegativeBalance, negativeMonths,
  JAPAN_HOLIDAY_RULES, WEEKDAY_NAMES, amountForDate, describeHolidayRule, generateOccurrences,
  holidayListForYear, monthEnd, monthlySummaries, occurrenceToTransaction, parseUsageText,
  previewAmountRevision, previewBulkImport, previewTermination, reviseTransactionAmounts,
  monthsBetweenYm, simulateLoan, summarizeCycle, TAX_KINDS, taxPaymentDate, terminateTransactions, todayTokyo, validateHolidayException, validateHolidayRule, weekday,
  type Prepayment, type RateChange,
  type Account, type AmountRevisionPreview, type Card, type CardBillingCycle,
  type CardCycleSummary, type CardUsageItem, type HolidayEntry, type HolidayException,
  type HolidayRule, type HolidayRuleType, type RecurrenceRule, type TaxKind,
  type TaxPayment, type TaxSetting, type TerminationPreview, type Transaction,
} from './shared';
import { demoAccounts, demoCard, demoNotifications, demoReferenceItems, demoTransactions, demoUsage, type DemoNotification } from './demoData';
import { apiGet, apiSend } from './api';

type AmountRevisionResult = AmountRevisionPreview & {
  cardSync?: {
    cardName: string; oldPlannedYen: number; newPlannedYen: number;
    totalYen?: number; recurringYen?: number;
    updatesDefault: boolean; updatedCycleCount: number;
  } | null;
};
type View = 'home' | 'daily' | 'monthly' | 'card' | 'notice' | 'transfer' | 'entry' | 'rules' | 'tax' | 'reference' | 'accounts' | 'holidays' | 'loan';
const yen = (n: number) => `${n < 0 ? '-' : ''}${Math.abs(n).toLocaleString()}円`;
const signed = (n: number) => `${n > 0 ? '+' : ''}${yen(n)}`;
const todayIso = () => todayTokyo();
// Money inputs accept commas, full-width digits and a trailing 円,
// e.g. "438,935" / "４３８９３５" / "438935円" all parse to 438935.
const parseYen = (v: string): number => {
  const normalized = v
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[，,、\s円]/g, '')
    .replace(/−/g, '-');
  return normalized === '' || normalized === '-' ? NaN : Number(normalized);
};
const NAV: { id: View; label: string }[] = [
  { id: 'home', label: 'ホーム' }, { id: 'daily', label: '日別残高' },
  { id: 'monthly', label: '36か月' }, { id: 'card', label: 'カード消込' },
  { id: 'transfer', label: '振替入力' }, { id: 'entry', label: '入出金入力' },
  { id: 'rules', label: '定期ルール' }, { id: 'tax', label: '税金' },
  { id: 'accounts', label: '口座管理' },
  { id: 'holidays', label: '休日条件' },
  { id: 'reference', label: '参考情報' },
  { id: 'notice', label: '通知' }, { id: 'loan', label: '住宅ローン' },
];

export default function App() {
  const [view, setView] = useState<View>('home');
  const [editingTx, setEditingTx] = useState<Transaction | null>(null);
  const [dailyYm, setDailyYm] = useState(todayIso().slice(0, 7));
  const [dismissedShortages, setDismissedShortages] = useState<{ accountId: string; ym: string }[]>([]);
  const [showMoreNav, setShowMoreNav] = useState(false);
  const [demoMode, setDemoMode] = useState(true);
  const [accounts, setAccounts] = useState<Account[]>(demoAccounts);
  const [txs, setTxs] = useState<Transaction[]>(demoTransactions);
  const [usage, setUsage] = useState<CardUsageItem[]>(demoUsage);
  const [notifications, setNotifications] = useState<DemoNotification[]>(demoNotifications);
  const [reference, setReference] = useState<{ id: string; kind: string; title: string;
    expectedDate?: string; amountYen?: number; converted: boolean }[]>(demoReferenceItems);
  async function loadReference() {
    const rows = await apiGet<{ id: string; kind: string; title: string;
      expected_date: string | null; amount_yen: number | null;
      converted_transaction_id: string | null; converted_rule_id: string | null }[]>('/api/reference-items');
    setReference(rows.map((r) => ({
      id: r.id, kind: r.kind, title: r.title,
      expectedDate: r.expected_date ?? undefined,
      amountYen: r.amount_yen ?? undefined,
      converted: Boolean(r.converted_transaction_id || r.converted_rule_id),
    })));
  }
  const [message, setMessage] = useState('');
  const [cardTotals, setCardTotals] = useState<{ count: number; plannedYen: number; recordedYen: number } | null>(null);

  async function loadCardTotals() {
    try {
      const cards = await apiGet<Card[]>('/api/cards');
      const cycles = await Promise.all(cards.map((card) =>
        apiSend<CardCycleResponse>(`/api/cards/${card.id}/current-cycle`, 'POST', {})));
      setCardTotals({
        count: cards.length,
        plannedYen: cycles.reduce((sum, r) => sum + r.summary.plannedYen, 0),
        recordedYen: cycles.reduce((sum, r) => sum + r.summary.recordedYen, 0),
      });
    } catch { /* keep previous totals */ }
  }
  useEffect(() => { if (!demoMode) void loadCardTotals(); }, [demoMode]);

  /** Reload transactions and home card totals together (both sides). */
  async function reloadTxsAndCards() {
    setTxs(await apiGet<Transaction[]>('/api/transactions'));
    await loadCardTotals();
  }

  useEffect(() => {
    (async () => {
      try {
        const [acc, transactions] = await Promise.all([
          apiGet<Account[]>('/api/accounts'),
          apiGet<Transaction[]>('/api/transactions'),
        ]);
        // API reachable = real data mode, even before any account exists.
        setAccounts(acc); setTxs(transactions); setDemoMode(false);
        await loadReference().catch(() => { /* keep demo list */ });
        const notifs = await apiGet<{ id: string; title: string; body: string; created_at: string; is_read: number }[]>('/api/notifications').catch(() => []);
        setNotifications(notifs.map((n) => ({ id: n.id, title: n.title, body: n.body, createdAt: n.created_at, isRead: n.is_read === 1 })));
        const dismissed = await apiGet<{ account_id: string; ym: string }[]>('/api/dismissed-shortages').catch(() => []);
        setDismissedShortages(dismissed.map((d) => ({ accountId: d.account_id, ym: d.ym })));
        const pending = localStorage.getItem('cashflow-pending-edit');
        if (pending) {
          localStorage.removeItem('cashflow-pending-edit');
          const draft = JSON.parse(pending) as Transaction;
          setEditingTx(draft);
          setView(draft.kind === 'transfer' ? 'transfer' : 'entry');
          setMessage('前回保存できなかった入力を復元しました。内容を確認して、もう一度更新してください。');
        }
      } catch { /* demo mode */ }
    })();
  }, []);

  const unread = notifications.filter((n) => !n.isRead).length;
  const horizon = addMonths(todayIso(), 36);
  // One warning per account: the earliest breach outside confirmed months,
  // so confirming a month surfaces the next shortage month for that account.
  const shortages = useMemo(
    () => accounts.map((a) => ({
      account: a,
      shortage: findShortage(a, txs, horizon,
        dismissedShortages.filter((d) => d.accountId === a.id).map((d) => d.ym)),
    })).filter((s) => s.shortage),
    [accounts, txs, horizon, dismissedShortages],
  );
  const dismissedCount = dismissedShortages.filter((d) => accounts.some((a) => a.id === d.accountId)).length;
  const monthly = useMemo(() => monthlySummaries(accounts, txs, todayIso().slice(0, 7), 36), [accounts, txs]);
  const cardSummary = demoMode
    ? summarizeCycle(demoCard.plannedYen, usage)
    : summarizeCycle(cardTotals?.plannedYen ?? 0,
        [{ cycleId: '', usedDate: todayIso(), merchant: '', amountYen: cardTotals?.recordedYen ?? 0 }]);
  const total = accounts.reduce((s, a) => s + balanceOn(a, txs, todayIso()), 0);
  const upcoming = txs.filter((t) => t.scheduledDate >= todayIso()).sort((a, b) => a.scheduledDate.localeCompare(b.scheduledDate)).slice(0, 8);
  const accountName = (id?: string) => accounts.find((a) => a.id === id)?.name ?? '';

  async function addTransaction(t: Omit<Transaction, 'id'>) {
    try {
    if (!demoMode) {
      const created = await apiSend<Transaction>('/api/transactions', 'POST', t);
      setTxs((prev) => [...prev, created]);
    } else {
      setTxs((prev) => [...prev, { ...t, id: `local-${Date.now()}` }]);
    }
    setMessage('登録しました。日別・月別・口座別へ自動反映されます。');
    } catch (e) {
      setMessage(`登録できませんでした：${e instanceof Error ? e.message : '不明なエラー'}`);
    }
  }

  async function saveEditedTransaction(t: Transaction) {
    try {
    if (!demoMode) {
      await apiSend(`/api/transactions/${t.id}`, 'PUT', t);
      await reloadTxsAndCards();
    } else {
      setTxs((prev) => prev.map((x) => x.id === t.id ? { ...t, isOverridden: true } : x));
    }
    setEditingTx(null);
    setView('daily');
    localStorage.removeItem('cashflow-pending-edit');
    setMessage(`「${t.name}」を更新しました。この回だけの変更として保護され、定期ルールの再生成でも上書きされません。`);
    } catch (e) {
      localStorage.setItem('cashflow-pending-edit', JSON.stringify(t));
      setMessage(`更新できませんでした：${e instanceof Error ? e.message : '不明なエラー'}`);
    }
  }

  async function deleteEditedTransaction(t: Transaction) {
    try {
    if (!demoMode) {
      await apiSend(`/api/transactions/${t.id}`, 'DELETE');
      await reloadTxsAndCards();
    } else {
      setTxs((prev) => prev.filter((x) => x.id !== t.id));
    }
    setEditingTx(null);
    setView('daily');
    setMessage(`「${t.name}」（${t.scheduledDate}）を削除しました。`);
    } catch (e) {
      setMessage(`削除できませんでした：${e instanceof Error ? e.message : '不明なエラー'}`);
    }
  }

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="brand">キャッシュフロー</div>
        <nav>
          {NAV.map((n) => (
            <button key={n.id} className={view === n.id ? 'on' : ''} onClick={() => { if (n.id === 'entry' || n.id === 'transfer') setEditingTx(null); setView(n.id); }}>
              {n.label}{n.id === 'notice' && unread > 0 ? `（${unread}）` : ''}
            </button>
          ))}
        </nav>
      </aside>
      <main className="main" key={demoMode ? 'demo' : 'api'}>
        {demoMode && <div className="demo-banner">デモモード：APIに接続できないため仮データを表示しています。入力はこの画面内だけに反映されます。</div>}
        {!demoMode && accounts.length === 0 && <div className="demo-banner">口座がまだ登録されていません。「口座管理」から銀行口座と初期残高を登録してください。</div>}
        {message && <div className="toast" onClick={() => setMessage('')}>{message}</div>}

        {view === 'home' && (
          <>
            <header className="top">
              <div><h1>ホーム</h1><div className="sub">{todayIso()} 時点の見込み</div></div>
              <button className="bell" aria-label={`通知 未読${unread}件`} onClick={() => setView('notice')}>
                <svg viewBox="0 0 24 24"><path d="M18 8a6 6 0 1 0-12 0c0 7-3 8-3 8h18s-3-1-3-8" /><path d="M10 21a2 2 0 0 0 4 0" /></svg>
                {unread > 0 && <span className="badge-num">{unread}</span>}
              </button>
            </header>
            <section className="grid g4">
              <div className="card"><div className="label">全口座合計</div><div className="num">{yen(total)}</div><div className="sub">今日時点</div></div>
              <div className="card"><div className="label">最低残高を下回る見込み</div>
                <div className="num" style={{ color: shortages.length ? '#b4553f' : '#27785c' }}>{shortages.length ? `${shortages.length}口座` : 'なし'}</div>
                <div className="sub">36か月先まで</div></div>
              <div className="card"><div className="label">カード使える残り</div><div className="num">{yen(cardSummary.remainingYen)}</div>
                <div className="sub">{demoMode ? `利用予定 ${yen(cardSummary.plannedYen)}`
                  : cardTotals && cardTotals.count > 0
                    ? `${cardTotals.count}枚合計・利用予定 ${yen(cardSummary.plannedYen)}・記録済み ${yen(cardSummary.recordedYen)}`
                    : 'カード未登録'}</div></div>
              <div className="card"><div className="label">修繕積立金（別枠累計）</div><div className="num">{yen(0)}</div><div className="sub">口座残高には含めません</div></div>
            </section>
            {shortages.map(({ account, shortage }) => shortage && (
              <div key={account.id} className="card warn">
                {shortage.firstBelowDate} に {account.name} が最低残高を下回る見込みです。不足額は約{yen(shortage.shortageYen)}です。
                <div>
                  <button className="link" onClick={() => setView('transfer')}>振替を入力する</button>
                  {'　'}
                  <button className="link" onClick={async () => {
                    const ym = shortage.firstBelowDate.slice(0, 7);
                    if (!demoMode) await apiSend('/api/dismissed-shortages', 'POST', { accountId: account.id, ym });
                    setDismissedShortages((prev) => [...prev, { accountId: account.id, ym }]);
                    setMessage(`${account.name}の${ym}の不足警告を確認済みにしました。この月は表示しません。`);
                  }}>確認済みにする（この月は表示しない）</button>
                </div>
              </div>
            ))}
            {dismissedCount > 0 && (
              <p className="sub">確認済みの不足警告が{dismissedCount}件あります。
                <button className="link" onClick={async () => {
                  if (!demoMode) await apiSend('/api/dismissed-shortages', 'DELETE');
                  setDismissedShortages([]);
                }}>再表示する</button>
              </p>
            )}
            <section className="grid g2">
              <div className="card"><h2>月末残高の推移</h2><BalanceChart months={monthly.map((m) => m.ym)} values={monthly.map((m) => m.endBalanceYen)} /></div>
              <div className="card"><h2>口座別残高</h2>
                {accounts.map((a) => (
                  <div key={a.id} className="row stack-mobile"><span>{a.name}</span><b className="amt">{yen(balanceOn(a, txs, todayIso()))}</b></div>
                ))}
              </div>
            </section>
            <section className="card"><h2>次の入出金</h2>
              {upcoming.map((t) => {
                const move = expandMovements([t])[0];
                return (
                  <div key={t.id} className="row stack-mobile">
                    <span>{t.scheduledDate}　{t.name}<br /><span className="sub">{accountName(t.accountId ?? t.fromAccountId)}</span></span>
                    <b className={`amt ${move && move.amountYen > 0 ? 'plus' : 'minus'}`}>{move ? signed(move.amountYen) : yen(t.amountYen)}</b>
                  </div>
                );
              })}
            </section>
          </>
        )}

        {view === 'daily' && <DailyView accounts={accounts} txs={txs} demoMode={demoMode} ym={dailyYm} setYm={setDailyYm}
            goTransfer={() => setView('transfer')}
            onEdit={(t) => { setEditingTx(t); setView(t.kind === 'transfer' ? 'transfer' : 'entry'); }} />}
        {view === 'monthly' && (
          <MonthlyView accounts={accounts} txs={txs} monthly={monthly}
            onOpenMonth={(ym) => { setDailyYm(ym); setView('daily'); }}
            onEdit={(t) => { setEditingTx(t); setView(t.kind === 'transfer' ? 'transfer' : 'entry'); }} />
        )}

        {view === 'loan' && <LoanView />}
        {view === 'card' && (
          <CardView usage={usage} setUsage={setUsage} demoMode={demoMode} notify={setMessage}
            goRules={() => setView('rules')}
            onChanged={reloadTxsAndCards} />
        )}

        {view === 'notice' && (
          <>
            <header className="top"><div><h1>通知</h1><div className="sub">未読 {unread}件</div></div>
              <button className="btn ghost" onClick={() => setNotifications((ns) => ns.map((n) => ({ ...n, isRead: true })))}>すべて既読にする</button>
            </header>
            {notifications.map((n) => (
              <article key={n.id} className={`card ${n.isRead ? '' : 'unread'}`}>
                <div className="row"><b>{n.title}</b><span className="sub">{n.createdAt}</span></div>
                <p>{n.body}</p>
                {!n.isRead && <span className="badge warnb">未読</span>}
              </article>
            ))}
          </>
        )}

        {view === 'transfer' && <TransferForm key={editingTx?.id ?? 'new'} accounts={accounts} txs={txs}
            initial={editingTx?.kind === 'transfer' ? editingTx : null}
            onSubmit={addTransaction} onSaveEdit={saveEditedTransaction} onDeleteEdit={deleteEditedTransaction}
            onCancelEdit={() => { setEditingTx(null); setView('daily'); }} />}
        {view === 'entry' && <EntryForm key={editingTx?.id ?? 'new'} accounts={accounts} initial={editingTx}
            onSubmit={addTransaction} onSaveEdit={saveEditedTransaction} onDeleteEdit={deleteEditedTransaction}
            onCancelEdit={() => { setEditingTx(null); setView('daily'); }} />}
        {view === 'rules' && (
          <RulesView accounts={accounts} txs={txs} demoMode={demoMode} notify={setMessage}
            onGenerated={(rows) => setTxs((prev) => [...prev, ...rows])}
            onReplaceTxs={setTxs}
            onReload={reloadTxsAndCards} />
        )}
        {view === 'tax' && (
          <TaxView demoMode={demoMode} notify={setMessage} onReload={reloadTxsAndCards} />
        )}
        {view === 'accounts' && (
          <AccountManager accounts={accounts} demoMode={demoMode} notify={setMessage}
            onChange={setAccounts}
            onReload={async () => setAccounts(await apiGet<Account[]>('/api/accounts'))} />
        )}
        {view === 'holidays' && (
          <HolidayManager demoMode={demoMode} notify={setMessage} onChanged={reloadTxsAndCards} />
        )}
        {view === 'reference' && (
          <>
            <header className="top"><div><h1>参考情報</h1><div className="sub">残高計算には入りません。必要なものだけ概算予定へ変換できます。</div></div></header>
            {reference.map((r) => (
              <div key={r.id} className="card">
                <div className="row stack-mobile"><span><b>{r.title}</b><br /><span className="sub">{r.expectedDate ?? '時期未定'}</span></span>
                  <b className="amt">{r.amountYen ? yen(r.amountYen) : '—'}</b></div>
                {r.converted
                  ? <span className="badge">変換済み</span>
                  : <button className="btn" onClick={async () => {
                      if (!demoMode) {
                        // Convert on the server so the reference item is marked
                        // converted in the DB too (not just on this screen).
                        await apiSend(`/api/reference-items/${r.id}/convert`, 'POST', {
                          accountId: accounts[0].id, kind: 'expense',
                          scheduledDate: r.expectedDate ?? todayIso(),
                          amountYen: r.amountYen ?? 0,
                        });
                        await loadReference();
                        await reloadTxsAndCards();
                        setMessage('概算予定へ変換しました。日別・月別・口座別へ自動反映されます。');
                      } else {
                        await addTransaction({
                          kind: 'expense', accountId: accounts[0].id, name: r.title,
                          scheduledDate: r.expectedDate ?? todayIso(), amountYen: r.amountYen ?? 0, status: 'estimate',
                        });
                        setReference((prev) => prev.map((x) => x.id === r.id ? { ...x, converted: true } : x));
                      }
                    }}>概算予定へ変換</button>}
              </div>
            ))}
          </>
        )}
      </main>
      {showMoreNav && (
        <div className="moremenu">
          {NAV.slice(4).map((n) => (
            <button key={n.id} className={view === n.id ? 'on' : ''}
              onClick={() => { setView(n.id); setShowMoreNav(false); }}>
              {n.label}{n.id === 'notice' && unread > 0 ? `（${unread}）` : ''}
            </button>
          ))}
        </div>
      )}
      <nav className="bottomnav">
        {NAV.slice(0, 4).map((n) => (
          <button key={n.id} className={view === n.id ? 'on' : ''}
            onClick={() => { setView(n.id); setShowMoreNav(false); }}>{n.label}</button>
        ))}
        <button className={showMoreNav || NAV.slice(4).some((n) => n.id === view) ? 'on' : ''}
          onClick={() => setShowMoreNav((v) => !v)}>その他{unread > 0 ? `(${unread})` : ''}</button>
      </nav>
    </div>
  );
}

function BalanceChart({ months, values }: { months: string[]; values: number[] }) {
  if (values.length === 0) return null;
  const W = 680; const H = 230;
  const padL = 64; const padR = 16; const padT = 14; const padB = 30;
  const plotW = W - padL - padR; const plotH = H - padT - padB;
  // Y axis: 500,000 yen steps (doubled only if the range is very wide).
  let step = 500_000;
  while ((Math.max(...values) - Math.min(...values)) / step > 12) step *= 2;
  const yMin = Math.floor(Math.min(...values) / step) * step;
  const yMax = Math.max(yMin + step, Math.ceil(Math.max(...values) / step) * step);
  const x = (i: number) => padL + (values.length === 1 ? plotW / 2 : (i / (values.length - 1)) * plotW);
  const y = (v: number) => padT + (1 - (v - yMin) / (yMax - yMin)) * plotH;
  const ticks: number[] = [];
  for (let v = yMin; v <= yMax; v += step) ticks.push(v);
  const yLabel = (v: number) => v === 0 ? '0' : `${v / 10_000}万`;
  const points = values.map((v, i) => `${x(i)},${y(v)}`).join(' ');
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label="残高推移グラフ">
      {ticks.map((v) => (
        <g key={v}>
          <line x1={padL} x2={W - padR} y1={y(v)} y2={y(v)}
            stroke={v === 0 ? '#b9ac93' : '#e7dfcf'} strokeWidth="1" />
          <text x={padL - 8} y={y(v) + 4} textAnchor="end" fontSize="11" fill="#6b756e">{yLabel(v)}</text>
        </g>
      ))}
      {months.map((ym, i) => {
        const month = Number(ym.slice(5, 7));
        if (month === 1) {
          return (
            <g key={ym}>
              <line x1={x(i)} x2={x(i)} y1={padT} y2={padT + plotH} stroke="#c9bda2" strokeWidth="1.5" />
              <text x={x(i)} y={H - 8} textAnchor="middle" fontSize="11" fill="#6b756e">{ym.slice(0, 4)}年</text>
            </g>
          );
        }
        if (month % 3 === 1) { // Apr / Jul / Oct: quarter marks, dotted, no label
          return (
            <line key={ym} x1={x(i)} x2={x(i)} y1={padT} y2={padT + plotH}
              stroke="#d8cfba" strokeWidth="1" strokeDasharray="3 4" />
          );
        }
        return null;
      })}
      <polyline points={points} fill="none" stroke="#315c4d" strokeWidth="3" strokeLinejoin="round" />
    </svg>
  );
}

function MonthlyView({ accounts, txs, monthly, onEdit, onOpenMonth }: {
  accounts: Account[]; txs: Transaction[];
  monthly: ReturnType<typeof monthlySummaries>;
  onEdit: (t: Transaction) => void;
  onOpenMonth: (ym: string) => void;
}) {
  const negative = useMemo(
    () => negativeMonths(accounts, txs, monthly.map((m) => m.ym)),
    [accounts, txs, monthly],
  );
  const [openKey, setOpenKey] = useState<string | null>(null);
  const breakdown = useMemo(() => {
    const txById = new Map(txs.map((t) => [t.id, t]));
    const accountName = (id: string) => accounts.find((a) => a.id === id)?.name ?? '';
    // ym -> income/expense -> grouped items (same label + confirmed state)
    const byMonth = new Map<string, { income: Map<string, MonthlyItem>; expense: Map<string, MonthlyItem> }>();
    interface MonthlyItem {
      label: string; amountYen: number; confirmed: boolean; txs: Transaction[];
    }
    for (const m of expandMovements(txs)) {
      const tx = txById.get(m.transactionId);
      // Monthly view is all accounts combined, so transfers are not shown
      // as income/expense (they still appear in the daily per-account view).
      if (!tx || tx.kind === 'transfer' || m.amountYen === 0) continue;
      const ym = m.date.slice(0, 7);
      const side = m.amountYen > 0 ? 'income' : 'expense';
      const label = `${tx.name}（${accountName(m.accountId)}）`;
      const confirmed = tx.status === 'confirmed' || tx.status === 'actual';
      const month = byMonth.get(ym) ?? { income: new Map(), expense: new Map() };
      const key = `${label}|${confirmed ? 'c' : 'u'}`;
      const item: MonthlyItem = month[side].get(key) ?? { label, amountYen: 0, confirmed, txs: [] };
      item.amountYen += m.amountYen;
      if (!item.txs.some((t) => t.id === tx.id)) item.txs.push(tx);
      month[side].set(key, item);
      byMonth.set(ym, month);
    }
    const sorted = (map: Map<string, MonthlyItem>) =>
      [...map.values()].sort((a, b) => Math.abs(b.amountYen) - Math.abs(a.amountYen));
    return new Map([...byMonth].map(([ym, v]) => [ym, {
      income: sorted(v.income), expense: sorted(v.expense),
    }]));
  }, [accounts, txs]);

  const cell = (ym: string, side: 'income' | 'expense', totalYen: number) => {
    const key = `${ym}-${side}`;
    const items = breakdown.get(ym)?.[side] ?? [];
    if (items.length === 0) return <span className="sub">—</span>;
    return (
      <span className={`tx-total-wrap${openKey === key ? ' open' : ''}`}>
        <button className={`tx-total${side === 'income' ? ' plus' : ' minus'}`}
          aria-label={`${ym}の${side === 'income' ? '収入' : '支出'}内訳を表示`}
          onClick={() => setOpenKey(openKey === key ? null : key)}>
          {yen(totalYen)}
        </button>
        <span className={`tx-popover monthly-popover${side === 'expense' ? ' right' : ''}`} role="tooltip">
          <span className="tx-popover-head">{ym} {side === 'income' ? '収入' : '支出'}の内訳</span>
          {items.map((item) => (
            <button key={`${item.label}-${item.confirmed}`}
              className={`tx-popover-item${item.confirmed ? '' : ' unconfirmed'}`}
              title={item.txs.length === 1 ? 'クリックして金額・状態を編集' : undefined}
              onClick={() => { if (item.txs.length === 1) onEdit(item.txs[0]); }}>
              <span>{item.label}{item.txs.length > 1 ? ` ×${item.txs.length}` : ''}</span>
              <b>{signed(item.amountYen)}</b>
            </button>
          ))}
        </span>
      </span>
    );
  };

  return (
    <>
      <header className="top"><div><h1>36か月見込み</h1><div className="sub">月別表示は日別予定の集計です</div></div></header>
      <section className="card"><h2>月末残高の推移</h2><BalanceChart months={monthly.map((m) => m.ym)} values={monthly.map((m) => m.endBalanceYen)} /></section>
      <section className="card table-wrap"><table>
        <thead><tr><th>月</th><th>収入</th><th>支出</th><th>差し引き</th><th>月末残高</th></tr></thead>
        <tbody>{monthly.map((m) => (
          <tr key={m.ym}>
            <td><button className="month-link" onClick={() => onOpenMonth(m.ym)}
              aria-label={`${m.ym}の日別残高を開く`}>{m.ym}</button>
              {negative.has(m.ym) && <span className="negative-mark"
                title="この月の中で、どこかの口座の残高がマイナスになる日があります">！</span>}</td>
            <td>{cell(m.ym, 'income', m.incomeYen)}</td>
            <td>{cell(m.ym, 'expense', -m.expenseYen)}</td>
            <td>{signed(m.netYen)}</td>
            <td><b>{yen(m.endBalanceYen)}</b></td>
          </tr>
        ))}</tbody>
      </table></section>
      <p className="sub">
        収入・支出の金額にマウスを乗せる（スマホではタップする）と内訳が吹き出しで出ます。
        背景が白い行は確定・実績、薄いピンクの行は未確定（見込み・概算）です。
        内訳が1件の行はクリックで編集できます。口座間の振替は収入・支出に含めません。
        年月の後ろの「！」は、その月の中でどこかの口座がマイナスになる日がある印です。年月の文字をクリックすると、その月の日別残高へ移動します。
      </p>
      <p className="sub">修繕積立金は別枠累計として表示し、口座残高には含めません。</p>
    </>
  );
}

interface LoanSettings {
  monthlyPrincipal: string; bonusPrincipal: string; startYm: string; termYears: string;
  bonusMonths: string; rates: RateChange[]; prepayments: { ym: string; amount: string }[];
}
const DEFAULT_LOAN: LoanSettings = {
  monthlyPrincipal: '73000000', bonusPrincipal: '7000000', startYm: '2026-05', termYears: '35',
  bonusMonths: '1,7',
  rates: [{ fromYm: '2026-05', annualRatePercent: 0.64 }, { fromYm: '2027-02', annualRatePercent: 1.34 }],
  prepayments: [],
};

function LoanView() {
  const [settings, setSettings] = useState<LoanSettings>(() => {
    try {
      const saved = localStorage.getItem('cashflow-loan');
      return saved ? { ...DEFAULT_LOAN, ...JSON.parse(saved) } : DEFAULT_LOAN;
    } catch { return DEFAULT_LOAN; }
  });
  const update = (next: LoanSettings) => {
    setSettings(next);
    localStorage.setItem('cashflow-loan', JSON.stringify(next));
  };
  const params = {
    monthlyPrincipalYen: parseYen(settings.monthlyPrincipal) || 0,
    bonusPrincipalYen: parseYen(settings.bonusPrincipal) || 0,
    startYm: settings.startYm,
    termYears: Number(settings.termYears) || 35,
    bonusMonths: settings.bonusMonths.split(/[,、]/).map((v) => Number(v.trim())).filter((v) => v >= 1 && v <= 12),
    rates: settings.rates,
  };
  const prepayments: Prepayment[] = settings.prepayments
    .filter((p) => p.ym && parseYen(p.amount) > 0)
    .map((p) => ({ ym: p.ym, amountYen: parseYen(p.amount) }));
  const base = useMemo(() => simulateLoan(params), [JSON.stringify(params)]);
  const withPrepay = useMemo(() => simulateLoan(params, prepayments), [JSON.stringify(params), JSON.stringify(prepayments)]);
  const shown = prepayments.length ? withPrepay : base;
  const savedInterest = base.totalInterestYen - withPrepay.totalInterestYen;
  const shortened = monthsBetweenYm(withPrepay.endYm, base.endYm);
  const todayYm = todayIso().slice(0, 7);
  const currentRow = [...shown.rows].reverse().find((r) => r.ym <= todayYm);
  const nextRow = shown.rows.find((r) => r.ym > todayYm);
  const yearly = useMemo(() => {
    const map = new Map<string, { payment: number; interest: number; principal: number; balance: number }>();
    for (const r of shown.rows) {
      const y = r.ym.slice(0, 4);
      const row = map.get(y) ?? { payment: 0, interest: 0, principal: 0, balance: 0 };
      row.payment += r.monthlyPaymentYen + r.bonusPaymentYen + r.prepaymentYen;
      row.interest += r.interestYen;
      row.principal += r.principalYen;
      row.balance = r.balanceYen;
      map.set(y, row);
    }
    return [...map.entries()];
  }, [shown]);

  return (
    <>
      <header className="top"><div><h1>住宅ローン返済予定</h1>
        <div className="sub">金利が変わるたびに返済額を再計算します（5年ルールなし）。繰上返済は期間短縮型です。</div></div></header>
      <section className="grid g2">
        <div className="card"><h2>借入条件</h2>
          <div className="field"><label>毎月返済分の元本</label>
            <input inputMode="numeric" value={settings.monthlyPrincipal}
              onChange={(e) => update({ ...settings, monthlyPrincipal: e.target.value })} /></div>
          <div className="field"><label>ボーナス払い分の元本</label>
            <input inputMode="numeric" value={settings.bonusPrincipal}
              onChange={(e) => update({ ...settings, bonusPrincipal: e.target.value })} /></div>
          <div className="field"><label>返済開始（年月）</label>
            <input type="month" value={settings.startYm}
              onChange={(e) => update({ ...settings, startYm: e.target.value })} /></div>
          <div className="field"><label>返済期間（年）</label>
            <input inputMode="numeric" value={settings.termYears}
              onChange={(e) => update({ ...settings, termYears: e.target.value })} /></div>
          <div className="field"><label>ボーナス払いの月（カンマ区切り）</label>
            <input value={settings.bonusMonths}
              onChange={(e) => update({ ...settings, bonusMonths: e.target.value })} /></div>
          <h2>金利</h2>
          {settings.rates.map((r, i) => (
            <div className="row" key={i} style={{ gap: 8 }}>
              <input type="month" value={r.fromYm} aria-label="適用開始年月"
                onChange={(e) => update({ ...settings, rates: settings.rates.map((x, j) => j === i ? { ...x, fromYm: e.target.value } : x) })} />
              <input inputMode="decimal" value={r.annualRatePercent} aria-label="年利（％）" style={{ width: 90 }}
                onChange={(e) => update({ ...settings, rates: settings.rates.map((x, j) => j === i ? { ...x, annualRatePercent: Number(e.target.value) || 0 } : x) })} />
              <span>％〜</span>
              {settings.rates.length > 1 && <button className="btn ghost" onClick={() =>
                update({ ...settings, rates: settings.rates.filter((_, j) => j !== i) })}>削除</button>}
            </div>
          ))}
          <button className="btn ghost" onClick={() => update({ ...settings,
            rates: [...settings.rates, { fromYm: todayYm, annualRatePercent: settings.rates[settings.rates.length - 1]?.annualRatePercent ?? 0 }] })}>
            ＋ 金利変更を追加</button>
        </div>
        <div className="card"><h2>繰上返済（期間短縮型）</h2>
          {settings.prepayments.map((p, i) => (
            <div className="row" key={i} style={{ gap: 8 }}>
              <input type="month" value={p.ym} aria-label="繰上返済の年月"
                onChange={(e) => update({ ...settings, prepayments: settings.prepayments.map((x, j) => j === i ? { ...x, ym: e.target.value } : x) })} />
              <input inputMode="numeric" value={p.amount} aria-label="繰上返済額" placeholder="例：1000000"
                onChange={(e) => update({ ...settings, prepayments: settings.prepayments.map((x, j) => j === i ? { ...x, amount: e.target.value } : x) })} />
              <button className="btn ghost" onClick={() =>
                update({ ...settings, prepayments: settings.prepayments.filter((_, j) => j !== i) })}>削除</button>
            </div>
          ))}
          <button className="btn ghost" onClick={() => update({ ...settings,
            prepayments: [...settings.prepayments, { ym: todayYm, amount: '1000000' }] })}>
            ＋ 繰上返済を追加</button>
          <p className="sub">繰上返済額は、毎月返済分とボーナス払い分へ残高の割合で充当する前提で計算します。手数料は含みません。</p>
          <h2>計算結果{prepayments.length ? '（繰上返済あり）' : ''}</h2>
          <div className="row"><span>毎月の返済額（現在の金利）</span><b>{yen(shown.monthlyPaymentYen)}</b></div>
          <div className="row"><span>ボーナス払い額（現在の金利）</span><b>{yen(shown.bonusPaymentYen)}</b></div>
          {currentRow && <div className="row"><span>残高（{currentRow.ym}支払い後）</span><b>{yen(currentRow.balanceYen)}</b></div>}
          {nextRow && <div className="row"><span>次回支払い（{nextRow.ym}）</span>
            <b>{yen(nextRow.monthlyPaymentYen + nextRow.bonusPaymentYen)}</b></div>}
          <div className="row"><span>完済予定</span><b>{shown.endYm}</b></div>
          <div className="row"><span>利息の合計</span><b>{yen(shown.totalInterestYen)}</b></div>
          <div className="row"><span>支払いの合計</span><b>{yen(shown.totalPaymentYen)}</b></div>
          {prepayments.length > 0 && (
            <>
              <div className="row"><span>繰上返済の合計</span>
                <b>{yen(prepayments.reduce((s, p) => s + p.amountYen, 0))}</b></div>
              <div className="row"><span>利息の削減額</span><b>{yen(savedInterest)}</b></div>
              <div className="row"><span>短縮期間</span>
                <b>{Math.floor(shortened / 12)}年{shortened % 12}か月（{base.endYm} → {withPrepay.endYm}）</b></div>
            </>
          )}
        </div>
      </section>
      <section className="card table-wrap"><h2>直近12か月の返済予定{prepayments.length ? '（繰上返済あり）' : ''}</h2>
        <table>
          <thead><tr><th>年月</th><th>金利</th><th>毎月返済</th><th>ボーナス払い</th><th>合計支払い</th><th>うち利息</th><th>うち元本</th><th>残高</th></tr></thead>
          <tbody>{shown.rows.filter((r) => r.ym >= todayYm).slice(0, 12).map((r) => (
            <tr key={r.ym}><td>{r.ym}</td><td>{r.annualRatePercent}％</td>
              <td>{yen(r.monthlyPaymentYen)}</td>
              <td>{r.bonusPaymentYen ? yen(r.bonusPaymentYen) : '—'}</td>
              <td><b>{yen(r.monthlyPaymentYen + r.bonusPaymentYen + r.prepaymentYen)}</b></td>
              <td>{yen(r.interestYen)}</td><td>{yen(r.principalYen)}</td>
              <td><b>{yen(r.balanceYen)}</b></td></tr>
          ))}</tbody>
        </table>
      </section>
      <section className="card table-wrap"><h2>年ごとの返済予定{prepayments.length ? '（繰上返済あり）' : ''}</h2>
        <table>
          <thead><tr><th>年</th><th>支払い合計</th><th>うち利息</th><th>うち元本</th><th>年末残高</th></tr></thead>
          <tbody>{yearly.map(([y, r]) => (
            <tr key={y}><td>{y}年</td><td>{yen(r.payment)}</td><td>{yen(r.interest)}</td>
              <td>{yen(r.principal)}</td><td><b>{yen(r.balance)}</b></td></tr>
          ))}</tbody>
        </table>
      </section>
      <p className="sub">銀行の計算方法（日割り・端数処理など）により、実際の返済額・残高とは数円〜数百円程度ずれる場合があります。</p>
    </>
  );
}


function DailyView({ accounts, txs, demoMode, ym, setYm, goTransfer, onEdit }: {
  accounts: Account[]; txs: Transaction[]; demoMode: boolean; ym: string; setYm: (v: string) => void;
  goTransfer: () => void; onEdit: (t: Transaction) => void;
}) {
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [holidayNames, setHolidayNames] = useState<Map<string, string>>(new Map());
  const year = Number(ym.slice(0, 4));
  useEffect(() => {
    if (demoMode) {
      setHolidayNames(new Map(holidayListForYear(year).map((h) => [h.date, h.name])));
      return;
    }
    let cancelled = false;
    apiGet<{ year: number; holidays: HolidayEntry[] }>(`/api/holidays?year=${year}`)
      .then((res) => { if (!cancelled) setHolidayNames(new Map(res.holidays.map((h) => [h.date, h.name]))); })
      .catch(() => { if (!cancelled) setHolidayNames(new Map(holidayListForYear(year).map((h) => [h.date, h.name]))); });
    return () => { cancelled = true; };
  }, [demoMode, year]);
  const rows = useMemo(() => {
    const perAccount = accounts.map((account) => {
      const daily = dailyBalances(account, txs, monthEnd(ym)).filter((d) => d.date.startsWith(ym));
      const items = new Map<string, { tx: Transaction; amountYen: number }[]>();
      for (const t of txs) {
        for (const m of expandMovements([t])) {
          if (m.accountId === account.id) {
            const list = items.get(m.date) ?? [];
            list.push({ tx: t, amountYen: m.amountYen });
            items.set(m.date, list);
          }
        }
      }
      return { account, daily, items };
    });
    const dates = perAccount[0]?.daily.map((d) => d.date) ?? [];
    return dates.map((date, i) => ({
      date,
      cells: perAccount.map(({ account, daily, items }) => {
        const dayItems = items.get(date) ?? [];
        return {
          account,
          items: dayItems,
          totalYen: dayItems.reduce((sum, x) => sum + x.amountYen, 0),
          balanceYen: daily[i]?.balanceYen ?? 0,
        };
      }),
    }));
  }, [accounts, txs, ym]);
  if (accounts.length === 0) return null;
  return (
    <>
      <header className="top"><div><h1>日別残高</h1><div className="sub">全口座を横に並べて表示します</div></div></header>
      <div className="monthbar">
        <button className="btn ghost" onClick={() => setYm(addMonthsToYm(ym, -1))}>‹ 前月</button>
        <input aria-label="年月" type="month" value={ym} onChange={(e) => e.target.value && setYm(e.target.value)} />
        <button className="btn ghost" onClick={() => setYm(addMonthsToYm(ym, 1))}>翌月 ›</button>
        <button className="btn" onClick={goTransfer}>振替を入力</button>
      </div>
      <section className="card table-wrap daily-all"><table>
        <thead>
          <tr>
            <th rowSpan={2} className="daily-date">日付</th>
            {accounts.map((a) => <th key={a.id} colSpan={2}>{a.name}</th>)}
          </tr>
          <tr>
            {accounts.map((a) => [
              <th key={`${a.id}-flow`}>入出金</th>,
              <th key={`${a.id}-bal`}>残高</th>,
            ])}
          </tr>
        </thead>
        <tbody>{rows.map((r) => (
          <tr key={r.date} className={hasNegativeBalance(r.cells.map((c) => c.balanceYen)) ? 'negative-day' : undefined}>
            <td className={`daily-date${weekday(r.date) === 0 || holidayNames.has(r.date) ? ' holiday' : ''}`}
              title={holidayNames.get(r.date)}>
              {Number(r.date.slice(8))}日({WEEKDAY_NAMES[weekday(r.date)]})
            </td>
            {r.cells.map((cell) => {
              const key = `${r.date}-${cell.account.id}`;
              return [
                <td key={`${key}-flow`} className="num-cell">
                  {cell.items.length === 0 ? <span className="sub">—</span> : (
                    <span className={`tx-total-wrap${openKey === key ? ' open' : ''}`}>
                      <button className={`tx-total${cell.totalYen < 0 ? ' minus' : ' plus'}`}
                        aria-label={`${cell.account.name} ${r.date}の内訳を表示`}
                        onClick={() => setOpenKey(openKey === key ? null : key)}>
                        {signed(cell.totalYen)}
                      </button>
                      <span className="tx-popover" role="tooltip">
                        {cell.items.map(({ tx, amountYen }) => (
                          <button key={tx.id}
                            className={`tx-popover-item${tx.status === 'confirmed' || tx.status === 'actual' ? '' : ' unconfirmed'}`}
                            title="クリックして金額・状態を編集"
                            onClick={() => onEdit(tx)}>
                            <span>{tx.kind === 'transfer'
                              ? `振替${amountYen < 0 ? '→' : '←'}${accounts.find((a) => a.id === (amountYen < 0 ? tx.toAccountId : tx.fromAccountId))?.name ?? ''}`
                              : tx.name}{tx.status === 'confirmed' ? '（確定）' : tx.status === 'actual' ? '（実績）' : ''}</span>
                            <b>{signed(amountYen)}</b>
                          </button>
                        ))}
                      </span>
                    </span>
                  )}
                </td>,
                <td key={`${key}-bal`} className="num-cell"><b>{yen(cell.balanceYen)}</b></td>,
              ];
            })}
          </tr>
        ))}</tbody>
      </table></section>
      <p className="sub">
        入出金はその日の合計だけを表示します。金額にマウスを乗せる（スマホではタップする）と内訳が吹き出しで出て、
        内訳をクリックするとその回の金額と状態（確定・実績など）を編集できます。
        ピンクの行は、その日にどこかの口座の残高がマイナスになる日です。
        休日に当たる予定は、項目ごとの設定で前営業日・翌営業日へずらして表示します。
      </p>
    </>
  );
}

function DemoCardView({ usage, setUsage, notify }: {
  usage: CardUsageItem[]; setUsage: (u: CardUsageItem[]) => void; notify: (m: string) => void;
}) {
  const summary = summarizeCycle(demoCard.plannedYen, usage);
  const [paste, setPaste] = useState('');
  const incoming = useMemo(() => parseUsageText(paste, 'demo-cycle'), [paste]);
  const preview = useMemo(() => previewBulkImport(demoCard.id, incoming, usage), [incoming, usage]);
  const [merchant, setMerchant] = useState('');
  const [amount, setAmount] = useState('');
  const [usedDate, setUsedDate] = useState(todayIso());
  return (
    <>
      <header className="top"><div><h1>カード消込</h1><div className="sub">{demoCard.name}・{demoCard.paymentDate} 支払い分</div></div><span className="badge">見込み</span></header>
      <section className="grid g4">
        <div className="card"><div className="label">利用予定金額</div><div className="num">{yen(summary.plannedYen)}</div></div>
        <div className="card"><div className="label">記録済み利用</div><div className="num">{yen(summary.recordedYen)}</div></div>
        <div className="card"><div className="label">使える残り</div><div className="num" style={{ color: summary.remainingYen < 0 ? '#b4553f' : '#27785c' }}>{yen(summary.remainingYen)}</div></div>
        <div className="card"><div className="label">支払い見込み</div><div className="num">{yen(summary.paymentForecastYen)}</div></div>
      </section>
      <section className="card"><h2>消込状況</h2>
        <div className="bar"><i style={{ width: `${Math.min(100, summary.usagePercent)}%` }} /></div>
        <div className="sub">{yen(summary.recordedYen)} / {yen(summary.plannedYen)}（{summary.usagePercent}%）</div>
      </section>
      <section className="grid g2">
        <div className="card"><h2>利用明細（全件）</h2>
          {usage.map((u, i) => (
            <div key={u.id ?? i} className="row stack-mobile"><span>{u.usedDate}　{u.merchant}</span><b className="amt">{yen(u.amountYen)}</b></div>
          ))}
          <h3>明細を1件追加</h3>
          <div className="field"><label>利用日</label><input type="date" value={usedDate} onChange={(e) => setUsedDate(e.target.value)} /></div>
          <div className="field"><label>店名・内容</label><input value={merchant} onChange={(e) => setMerchant(e.target.value)} placeholder="例：スーパー" /></div>
          <div className="field"><label>金額（返品・取消はマイナス）</label><input inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="例：8420" /></div>
          <button className="btn" onClick={() => {
            if (!merchant || !amount) return;
            setUsage([...usage, { cycleId: 'demo-cycle', usedDate, merchant, amountYen: parseYen(amount), source: 'manual' }]);
            setMerchant(''); setAmount(''); notify('明細を記録しました。使える残り額が更新されます。');
          }}>記録する</button>
        </div>
        <div className="card"><h2>一括入力</h2>
          <p className="sub">1行に「日付・店名・金額」をタブまたはカンマ区切りで貼り付けてください。Museのブラウザ入力でもこの画面を使います。</p>
          <textarea rows={7} value={paste} onChange={(e) => setPaste(e.target.value)}
            placeholder={'2026-12-21\tスーパー\t3,240\n2026-12-22\t書店\t1,980'} />
          <div className="row"><span>取り込み候補</span><b>{incoming.length}件</b></div>
          <div className="row"><span>合計</span><b>{yen(preview.totalYen)}</b></div>
          <div className="row"><span>重複候補</span>{preview.duplicates.length
            ? <span className="badge warnb">{preview.duplicates.length}件 要確認</span> : <b>なし</b>}</div>
          <button className="btn" disabled={preview.accepted.length === 0} onClick={() => {
            setUsage([...usage, ...preview.accepted]);
            setPaste('');
            notify(`${preview.accepted.length}件を取り込みました。重複候補${preview.duplicates.length}件は除外しました。`);
          }}>確認して取り込む</button>
        </div>
      </section>
    </>
  );
}

interface CardCycleResponse {
  card: Card;
  cycle: CardBillingCycle;
  usage: CardUsageItem[];
  summary: CardCycleSummary;
}

function CardView({ usage, setUsage, demoMode, notify, goRules, onChanged }: {
  usage: CardUsageItem[]; setUsage: (u: CardUsageItem[]) => void; demoMode: boolean;
  notify: (m: string) => void; goRules: () => void; onChanged: () => Promise<void>;
}) {
  if (demoMode) return <DemoCardView usage={usage} setUsage={setUsage} notify={notify} />;
  return <ApiCardView notify={notify} goRules={goRules} onChanged={onChanged} />;
}

function ApiCardView({ notify, goRules, onChanged }: {
  notify: (m: string) => void; goRules: () => void; onChanged: () => Promise<void>;
}) {
  const [cards, setCards] = useState<Card[]>([]);
  const [rules, setRules] = useState<RecurrenceRule[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [data, setData] = useState<CardCycleResponse | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [plannedInput, setPlannedInput] = useState('');
  const [paste, setPaste] = useState('');
  const [merchant, setMerchant] = useState('');
  const [amount, setAmount] = useState('');
  const [usedDate, setUsedDate] = useState(todayIso());
  const [allocation, setAllocation] = useState<'variable' | 'recurring'>('variable');
  const [chargeRuleId, setChargeRuleId] = useState('');
  const [bulkMode, setBulkMode] = useState<'variable' | 'match_recurring'>('match_recurring');
  // Link-an-existing-rule form
  const [linkRuleId, setLinkRuleId] = useState('');
  const [linkClosingDay, setLinkClosingDay] = useState('15');
  const [linkOffset, setLinkOffset] = useState('1');
  const [linkPlanned, setLinkPlanned] = useState('');

  async function loadCycle(cardId: string) {
    const res = await apiSend<CardCycleResponse>(`/api/cards/${cardId}/current-cycle`, 'POST', {});
    setData(res);
    setPlannedInput(String(res.card.defaultPlannedYen));
    return res;
  }
  async function loadAll(selectId?: string) {
    const [cardList, ruleList] = await Promise.all([
      apiGet<Card[]>('/api/cards'),
      apiGet<RecurrenceRule[]>('/api/recurrence-rules'),
    ]);
    setCards(cardList);
    setRules(ruleList);
    setLoaded(true);
    const target = selectId ?? (cardList.some((c) => c.id === selectedId) ? selectedId : cardList[0]?.id);
    if (target) {
      setSelectedId(target);
      await loadCycle(target);
    } else {
      setData(null);
    }
  }
  useEffect(() => { void loadAll().catch(() => setLoaded(true)); }, []);

  const summary = data?.summary;
  const incoming = useMemo(
    () => (data ? parseUsageText(paste, data.cycle.id) : []), [paste, data]);
  const preview = useMemo(
    () => (data ? previewBulkImport(data.card.id, incoming, data.usage) : null), [data, incoming]);
  const linkableRules = rules.filter((r) => r.kind === 'expense' && !r.cardId && r.isActive
    && (!r.endDate || r.endDate >= todayIso())
    && !cards.some((c) => c.recurrenceRuleId === r.id));
  const linkRule = linkableRules.find((r) => r.id === linkRuleId) ?? linkableRules[0];

  return (
    <>
      <header className="top"><div><h1>カード消込</h1>
        <div className="sub">{data
          ? `${data.card.name}・利用期間 ${data.cycle.periodStart} 〜 ${data.cycle.periodEnd}・${data.cycle.paymentDate} 支払い分`
          : '変動分の見込みと定期分を積み上げ、明細で消し込みます'}</div></div>
        {data && <span className="badge">見込み</span>}</header>

      {loaded && cards.length === 0 && (
        <section className="card">
          <h2>カードがまだ登録されていません</h2>
          <p className="sub">
            「定期ルール」画面で支払い方法に「カード支払いそのもの」を選び、
            締め日・支払月・変動分の見込み額を入力すると、カードとして登録されます。
            すでにカード支払いの定期ルールを作ってある場合は、下のフォームでそのルールに
            カード条件を付けることもできます。
          </p>
          <button className="btn" onClick={goRules}>定期ルール画面へ</button>
        </section>
      )}

      {cards.length > 0 && (
        <div className="field"><label>カード</label>
          <select value={data?.card.id ?? selectedId} onChange={async (e) => {
            setSelectedId(e.target.value);
            await loadCycle(e.target.value);
          }}>
            {cards.map((c) => <option key={c.id} value={c.id}>{c.name}（変動分の見込み {yen(c.defaultPlannedYen)}）</option>)}
          </select></div>
      )}

      {data && summary && (
        <>
          <section className="grid g4">
            <div className="card"><div className="label">この支払い分の利用予定金額（合計）</div><div className="num">{yen(summary.plannedYen)}</div></div>
            <div className="card"><div className="label">記録済み利用</div><div className="num">{yen(summary.recordedYen)}</div></div>
            <div className="card"><div className="label">変動分で使える残り</div><div className="num" style={{ color: summary.remainingVariableYen < 0 ? '#b4553f' : '#27785c' }}>{yen(summary.remainingVariableYen)}</div></div>
            <div className="card"><div className="label">支払い見込み</div><div className="num">{yen(summary.paymentForecastYen)}</div></div>
          </section>
          <section className="card"><h2>内訳（積み上げ）</h2>
            <div className="row"><span>変動分の見込み</span><b className="amt">{yen(summary.variablePlannedYen)}</b></div>
            <div className="row"><span>　記録済み（変動分）</span><span className="amt">{yen(summary.variableRecordedYen)}</span></div>
            <div className="row"><span>定期分の見込み</span><b className="amt">{yen(summary.recurringPlannedYen)}</b></div>
            {summary.recurringCharges.map((ch) => (
              <div key={`${ch.ruleId}-${ch.date}`} className="row stack-mobile">
                <span>　{ch.date}　{ch.name}{ch.confirmedYen !== undefined ? '（確定済み）' : ''}</span>
                <span className="amt">{ch.confirmedYen !== undefined
                  ? `${yen(ch.confirmedYen)}（見込み${yen(ch.forecastYen)}）`
                  : yen(ch.forecastYen)}</span>
              </div>
            ))}
            {summary.recurringCharges.length === 0 && (
              <p className="sub">定期分はまだありません。「定期ルール」画面で支払い方法を「カードで支払う」にして登録すると、ここに積み上がります。</p>
            )}
            <div className="row"><span>利用予定金額（合計）</span><b className="amt">{yen(summary.plannedYen)}</b></div>
          </section>
          <section className="card"><h2>消込状況</h2>
            <div className="bar"><i style={{ width: `${Math.min(100, summary.usagePercent)}%` }} /></div>
            <div className="sub">{yen(summary.recordedYen)} / {yen(summary.plannedYen)}（{summary.usagePercent}%）</div>
            {summary.variablePlannedYen !== data.card.defaultPlannedYen && (
              <p className="sub">
                この支払い分の変動分は{yen(summary.variablePlannedYen)}で、毎月の変動分見込み{yen(data.card.defaultPlannedYen)}とは別に
                個別変更されています。下の見込み額を変更しても、この支払い分の個別変更はそのまま残ります。
              </p>
            )}
            <h3>変動分の見込み額を変更</h3>
            <p className="sub">
              利用予定金額は「変動分の見込み額＋定期分（NISA積立・サブスクなど）」の積み上げです。
              ここで変えるのは変動分だけです。変更は、この周期
              （{data.cycle.periodStart} 〜 {data.cycle.periodEnd} 利用分）の支払日
              <b>{data.cycle.paymentDate}</b> 以降の未来分へ反映されます。
              ただし日別残高で個別変更した支払い分は、その金額のまま残ります。
              それより前の支払い（前周期分）は変わりません。
              支払い見込みは利用予定金額（合計）と記録済み利用額の大きい方です。
            </p>
            <div className="field"><label>変動分の見込み額（毎月）</label>
              <input inputMode="numeric" value={plannedInput} onChange={(e) => setPlannedInput(e.target.value)} /></div>
            <button className="btn" disabled={plannedInput === '' || parseYen(plannedInput) < 0
              || parseYen(plannedInput) === data.card.defaultPlannedYen}
              onClick={async () => {
                const res = await apiSend<CardCycleResponse>(
                  `/api/cards/${data.card.id}/planned`, 'PUT', { plannedYen: parseYen(plannedInput) });
                setData(res);
                setCards((prev) => prev.map((c) => c.id === res.card.id ? res.card : c));
                await onChanged();
                notify(`「${res.card.name}」の変動分の見込み額を${yen(res.card.defaultPlannedYen)}に変更しました。`
                  + `${res.cycle.paymentDate} の支払い見込みは${yen(res.summary.paymentForecastYen)}で、日別残高にも反映されています。`
                  + (res.summary.recordedYen > res.summary.plannedYen
                    ? `記録済み利用額${yen(res.summary.recordedYen)}が予定額を上回るため、支払い見込みは記録済み利用額になっています。` : ''));
              }}>変動分の見込み額を変更する</button>
          </section>
          <section className="grid g2">
            <div className="card"><h2>利用明細（全件）</h2>
              {data.usage.map((u, i) => (
                <div key={u.id ?? i} className="row stack-mobile">
                  <span>{u.usedDate}　{u.merchant}
                    <span className="badge">{u.allocation === 'recurring' ? '定期確定' : '変動分'}</span>
                  </span>
                  <span><b className="amt">{yen(u.amountYen)}</b>
                    {u.id && <button className="icon-btn danger" aria-label={`${u.merchant}の明細を削除`} title="明細を削除"
                      onClick={async () => {
                        if (!window.confirm(`「${u.merchant} ${yen(u.amountYen)}」の明細を削除しますか？`)) return;
                        await apiSend(`/api/card-usage/${u.id}`, 'DELETE');
                        await loadCycle(data.card.id);
                        await onChanged();
                        notify('明細を削除しました。使える残りと支払い見込みが更新されます。');
                      }}><TrashIcon /></button>}
                  </span>
                </div>
              ))}
              {data.usage.length === 0 && <p className="sub">まだ明細が記録されていません。</p>}
              <h3>明細を1件追加</h3>
              <div className="field"><label>消し込み方</label>
                <select value={allocation} onChange={(e) => setAllocation(e.target.value as 'variable' | 'recurring')}>
                  <option value="variable">変動分から消し込む</option>
                  <option value="recurring">定期の金額を確定させる</option>
                </select></div>
              {allocation === 'recurring' && (
                <div className="field"><label>確定させる定期分</label>
                  <select value={chargeRuleId || summary.recurringCharges.find((ch) => ch.confirmedYen === undefined)?.ruleId || ''}
                    onChange={(e) => setChargeRuleId(e.target.value)}>
                    {summary.recurringCharges.filter((ch) => ch.confirmedYen === undefined).map((ch) => (
                      <option key={`${ch.ruleId}-${ch.date}`} value={ch.ruleId}>
                        {ch.date}　{ch.name}（見込み{yen(ch.forecastYen)}）
                      </option>
                    ))}
                    {summary.recurringCharges.every((ch) => ch.confirmedYen !== undefined) && (
                      <option value="">（未確定の定期分がありません）</option>
                    )}
                  </select></div>
              )}
              <div className="field"><label>利用日</label><input type="date" value={usedDate} onChange={(e) => setUsedDate(e.target.value)} /></div>
              <div className="field"><label>店名・内容</label><input value={merchant} onChange={(e) => setMerchant(e.target.value)} placeholder="例：スーパー" /></div>
              <div className="field"><label>金額（返品・取消はマイナス）</label><input inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="例：8420" /></div>
              <button className="btn" disabled={!merchant || !amount
                || (allocation === 'recurring'
                  && !summary.recurringCharges.some((ch) => ch.confirmedYen === undefined))}
                onClick={async () => {
                  const charge = summary.recurringCharges.find((ch) => ch.confirmedYen === undefined
                    && (chargeRuleId ? ch.ruleId === chargeRuleId : true));
                  try {
                    await apiSend('/api/card-usage', 'POST', {
                      cardId: data.card.id, cycleId: data.cycle.id, usedDate, merchant,
                      amountYen: parseYen(amount), source: 'manual', allocation,
                      recurrenceRuleId: allocation === 'recurring' ? charge?.ruleId : undefined,
                    });
                  } catch (e) {
                    notify(e instanceof Error ? e.message : '記録できませんでした。');
                    return;
                  }
                  setMerchant(''); setAmount('');
                  await loadCycle(data.card.id);
                  await onChanged();
                  notify(allocation === 'recurring'
                    ? `「${charge?.name}」を${yen(parseYen(amount))}で確定しました。見込みとの差額分だけ支払い見込みが変わります。`
                    : '明細を記録しました。変動分で使える残りと支払い見込みが更新されます。');
                }}>記録する</button>
            </div>
            <div className="card"><h2>一括入力</h2>
              <p className="sub">1行に「日付・店名・金額」をタブまたはカンマ区切りで貼り付けてください。選択中のカードの現在周期へ取り込みます。</p>
              <div className="field"><label>消し込み方</label>
                <select value={bulkMode} onChange={(e) => setBulkMode(e.target.value as 'variable' | 'match_recurring')}>
                  <option value="match_recurring">店名が定期ルール名と一致するものは定期を確定、他は変動分</option>
                  <option value="variable">すべて変動分から消し込む</option>
                </select></div>
              <textarea rows={7} value={paste} onChange={(e) => setPaste(e.target.value)}
                placeholder={'2026-12-21\tスーパー\t3,240\n2026-12-22\t書店\t1,980'} />
              <div className="row"><span>取り込み候補</span><b>{incoming.length}件</b></div>
              <div className="row"><span>合計</span><b>{yen(preview?.totalYen ?? 0)}</b></div>
              <div className="row"><span>重複候補</span>{preview && preview.duplicates.length
                ? <span className="badge warnb">{preview.duplicates.length}件 要確認</span> : <b>なし</b>}</div>
              <button className="btn" disabled={!preview || preview.accepted.length === 0} onClick={async () => {
                const result = await apiSend<{ imported: number; skippedDuplicates: number; confirmedRecurring: number }>(
                  '/api/card-usage/bulk-import', 'POST',
                  { cardId: data.card.id, cycleId: data.cycle.id, items: incoming, allocationMode: bulkMode });
                setPaste('');
                await loadCycle(data.card.id);
                await onChanged();
                notify(`${result.imported}件を取り込みました（うち定期確定${result.confirmedRecurring}件）。重複候補${result.skippedDuplicates}件は除外しました。`);
              }}>確認して取り込む</button>
            </div>
          </section>
        </>
      )}

      {loaded && linkableRules.length > 0 && (
        <section className="card narrow">
          <h2>既存の定期ルールにカード条件を付ける</h2>
          <p className="sub">
            すでに作ってあるカード支払いの定期ルールを、そのままカードとして登録します。
            生成済みの支払い予定がそのまま支払い行になるため、二重計上にはなりません。
            入力するのは変動分の見込み額で、定期分は別に積み上がります。
          </p>
          <div className="field"><label>対象ルール（支出）</label>
            <select value={linkRule?.id ?? ''} onChange={(e) => setLinkRuleId(e.target.value)}>
              {linkableRules.map((r) => <option key={r.id} value={r.id}>{r.name}（毎月{r.dayOfMonth}日・{yen(amountForDate(r, todayIso()))}）</option>)}
            </select></div>
          <div className="field"><label>締め日</label>
            <input inputMode="numeric" value={linkClosingDay} onChange={(e) => setLinkClosingDay(e.target.value)} placeholder="例：15" /></div>
          <div className="field"><label>支払月（締め月から）</label>
            <select value={linkOffset} onChange={(e) => setLinkOffset(e.target.value)}>
              <option value="0">当月</option><option value="1">翌月</option><option value="2">翌々月</option>
            </select></div>
          <div className="field"><label>変動分の見込み額（毎月）</label>
            <input inputMode="numeric" value={linkPlanned} onChange={(e) => setLinkPlanned(e.target.value)}
              placeholder={linkRule ? `例：${amountForDate(linkRule, todayIso())}` : ''} /></div>
          <button className="btn wide" disabled={!linkRule || !linkClosingDay} onClick={async () => {
            if (!linkRule) return;
            try {
              const created = await apiSend<{ id: string }>('/api/cards', 'POST', {
                recurrenceRuleId: linkRule.id,
                closingDay: Number(linkClosingDay),
                paymentMonthOffset: Number(linkOffset),
                defaultPlannedYen: linkPlanned === '' ? amountForDate(linkRule, todayIso()) : parseYen(linkPlanned),
              });
              await loadAll(created.id);
              await onChanged();
              notify(`「${linkRule.name}」をカードとして登録しました。`);
            } catch (e) {
              notify(e instanceof Error ? e.message : '登録できませんでした。');
            }
          }}>カードとして登録する</button>
        </section>
      )}
    </>
  );
}

function TransferForm({ accounts, txs, initial, onSubmit, onSaveEdit, onDeleteEdit, onCancelEdit }: {
  accounts: Account[]; txs: Transaction[]; initial: Transaction | null;
  onSubmit: (t: Omit<Transaction, 'id'>) => Promise<void>;
  onSaveEdit: (t: Transaction) => Promise<void>;
  onDeleteEdit: (t: Transaction) => Promise<void>;
  onCancelEdit: () => void;
}) {
  const editing = initial !== null;
  const [from, setFrom] = useState(initial?.fromAccountId ?? accounts[0]?.id);
  const [to, setTo] = useState(initial?.toAccountId ?? accounts[1]?.id ?? accounts[0]?.id);
  const [amount, setAmount] = useState(initial ? String(initial.amountYen) : '50000');
  const [date, setDate] = useState(initial?.scheduledDate ?? todayIso());
  const [note, setNote] = useState(initial?.note ?? '');
  const [status, setStatus] = useState<Transaction['status']>(initial?.status ?? 'forecast');
  const fromAccount = accounts.find((a) => a.id === from);
  const toAccount = accounts.find((a) => a.id === to);
  const amt = parseYen(amount) || 0;
  return (
    <>
      <header className="top"><div>
        <h1>{editing ? '振替の編集' : '振替入力'}</h1>
        <div className="sub">{editing
          ? '金額・振替日・状態を変更すると、振替元と振替先の両方へ反映されます。'
          : '口座間の資金移動を1件で登録し、両口座へ反映します'}</div>
      </div>
      {editing && <button className="btn ghost" onClick={onCancelEdit}>← 日別残高に戻る</button>}
      </header>
      <section className="grid g2">
        <div className="card">
          <div className="field"><label>振替元口座</label>
            <select value={from} onChange={(e) => setFrom(e.target.value)}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}（残高 {yen(balanceOn(a, txs, todayIso()))}）</option>)}
            </select></div>
          <div className="field"><label>振替先口座</label>
            <select value={to} onChange={(e) => setTo(e.target.value)}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}（残高 {yen(balanceOn(a, txs, todayIso()))}）</option>)}
            </select></div>
          <div className="field"><label>金額</label><input inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} /></div>
          <div className="field"><label>振替日</label><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
          <div className="field"><label>メモ</label><input value={note} onChange={(e) => setNote(e.target.value)} placeholder="例：引き落とし前の補充" /></div>
          <div className="field"><label>状態</label>
            <select value={status} onChange={(e) => setStatus(e.target.value as Transaction['status'])}>
              <option value="estimate">概算</option><option value="forecast">見込み</option>
              <option value="confirmed">確定</option><option value="actual">実績</option>
            </select></div>
          <button className="btn wide" disabled={!from || !to || from === to || amt <= 0}
            onClick={() => {
              const fields = {
                kind: 'transfer' as const, fromAccountId: from, toAccountId: to,
                amountYen: amt, scheduledDate: date, name: initial?.name ?? '振替', note, status,
              };
              if (editing) void onSaveEdit({ ...initial, ...fields, accountId: undefined, isOverridden: true });
              else void onSubmit(fields);
            }}>
            {editing ? '振替を更新する' : '振替予定を登録する'}</button>
          {editing && (
            <button className="btn danger wide" style={{ marginTop: 10 }}
              onClick={() => {
                if (window.confirm(`振替（${initial.scheduledDate}・${yen(initial.amountYen)}）を削除しますか？両口座から消えます。`)) {
                  void onDeleteEdit(initial);
                }
              }}>
              この振替を削除する</button>
          )}
          {from === to && <p className="sub">振替元と振替先は別の口座を選んでください。</p>}
        </div>
        <div className="card"><h2>登録後の残高見込み</h2>
          {fromAccount && <div className="row stack-mobile"><span>{fromAccount.name}</span><b className="amt">{yen(balanceOn(fromAccount, txs, date))} → {yen(balanceOn(fromAccount, txs, date) - amt)}</b></div>}
          {toAccount && <div className="row stack-mobile"><span>{toAccount.name}</span><b className="amt">{yen(balanceOn(toAccount, txs, date))} → {yen(balanceOn(toAccount, txs, date) + amt)}</b></div>}
          <div className="row"><span>全口座合計</span><b>変わりません</b></div>
          <p className="sub">実際の銀行振込は行いません。日別残高・月別見込みへ自動反映されます。</p>
        </div>
      </section>
    </>
  );
}

function EntryForm({ accounts, initial, onSubmit, onSaveEdit, onDeleteEdit, onCancelEdit }: {
  accounts: Account[]; initial: Transaction | null;
  onSubmit: (t: Omit<Transaction, 'id'>) => Promise<void>;
  onSaveEdit: (t: Transaction) => Promise<void>;
  onDeleteEdit: (t: Transaction) => Promise<void>;
  onCancelEdit: () => void;
}) {
  const editing = initial !== null;
  const [kind, setKind] = useState<Transaction['kind']>(initial?.kind ?? 'expense');
  const [accountId, setAccountId] = useState(initial?.accountId ?? accounts[0]?.id);
  const [fromAccountId, setFromAccountId] = useState(initial?.fromAccountId ?? accounts[0]?.id);
  const [toAccountId, setToAccountId] = useState(initial?.toAccountId ?? accounts[1]?.id ?? accounts[0]?.id);
  const [name, setName] = useState(initial?.name ?? '');
  const [amount, setAmount] = useState(initial ? String(initial.amountYen) : '');
  const [date, setDate] = useState(initial?.scheduledDate ?? todayIso());
  const [status, setStatus] = useState<Transaction['status']>(initial?.status ?? 'forecast');
  const valid = Boolean(name.trim()) && parseYen(amount) > 0
    && (kind === 'transfer' ? Boolean(fromAccountId && toAccountId && fromAccountId !== toAccountId) : Boolean(accountId));
  return (
    <>
      <header className="top"><div>
        <h1>{editing ? '入出金の編集' : '入出金入力'}</h1>
        <div className="sub">{editing
          ? 'この回だけ金額・日付・状態を変更します。確定金額が分かったら状態を「確定」や「実績」にしてください。年末調整などで見込みを増やす場合もここで変更できます。'
          : '単発の収入・支出予定を登録します'}</div>
      </div>
      {editing && <button className="btn ghost" onClick={onCancelEdit}>← 日別残高に戻る</button>}
      </header>
      <section className="card narrow">
        <div className="field"><label>種別</label>
          <select value={kind} onChange={(e) => setKind(e.target.value as Transaction['kind'])}>
            <option value="expense">支出</option><option value="income">収入</option>
            {editing && <option value="transfer">振替</option>}
          </select></div>
        {kind === 'transfer' ? (<>
          <div className="field"><label>振替元口座</label>
            <select value={fromAccountId} onChange={(e) => setFromAccountId(e.target.value)}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select></div>
          <div className="field"><label>振替先口座</label>
            <select value={toAccountId} onChange={(e) => setToAccountId(e.target.value)}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select></div>
        </>) : (
          <div className="field"><label>口座</label>
            <select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select></div>
        )}
        <div className="field"><label>名前</label><input value={name} onChange={(e) => setName(e.target.value)} placeholder="例：固定資産税" /></div>
        <div className="field"><label>金額</label><input inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="例：45000" /></div>
        <div className="field"><label>予定日</label><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
        <div className="field"><label>状態</label>
          <select value={status} onChange={(e) => setStatus(e.target.value as Transaction['status'])}>
            <option value="estimate">概算</option><option value="forecast">見込み</option>
            <option value="confirmed">確定</option><option value="actual">実績</option>
          </select></div>
        {!valid && <p className="sub">名前と金額（0より大きい数値。カンマ付きでも可）を入力すると更新できます。</p>}
        <button className="btn wide" disabled={!valid}
          onClick={() => {
            const fields = {
              kind, name, amountYen: parseYen(amount), scheduledDate: date, status,
              accountId: kind === 'transfer' ? undefined : accountId,
              fromAccountId: kind === 'transfer' ? fromAccountId : undefined,
              toAccountId: kind === 'transfer' ? toAccountId : undefined,
            };
            if (editing) void onSaveEdit({ ...initial, ...fields, isOverridden: true });
            else void onSubmit(fields);
          }}>
          {editing ? 'この回を更新する' : '登録する'}</button>
        {editing && (
          <button className="btn danger wide" style={{ marginTop: 10 }}
            onClick={() => {
              if (window.confirm(`「${initial.name}」（${initial.scheduledDate}・${yen(initial.amountYen)}）を削除しますか？この回だけが消え、定期ルール自体は残ります。`)) {
                void onDeleteEdit(initial);
              }
            }}>
            この回を削除する</button>
        )}
      </section>
    </>
  );
}

const PlusIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
);
const PencilIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /></svg>
);
const TrashIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2m3 0-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" /></svg>
);

function RulesView({ accounts, txs, demoMode, notify, onGenerated, onReplaceTxs, onReload }: {
  accounts: Account[]; txs: Transaction[]; demoMode: boolean; notify: (m: string) => void;
  onGenerated: (rows: Transaction[]) => void;
  onReplaceTxs: (rows: Transaction[]) => void; onReload: () => Promise<void>;
}) {
  const [mode, setMode] = useState<'list' | 'create' | 'revise' | 'terminate'>('list');
  const [targetRuleId, setTargetRuleId] = useState('');
  const [rules, setRules] = useState<RecurrenceRule[]>([]);
  const [cards, setCards] = useState<Card[]>([]);
  const [loaded, setLoaded] = useState(false);

  async function loadRules() {
    if (demoMode) { setLoaded(true); return; }
    try {
      const [ruleList, cardList] = await Promise.all([
        apiGet<RecurrenceRule[]>('/api/recurrence-rules'),
        apiGet<Card[]>('/api/cards'),
      ]);
      setRules(ruleList);
      setCards(cardList);
    } catch { /* keep current list */ }
    setLoaded(true);
  }
  useEffect(() => { void loadRules(); }, [demoMode, mode]);

  const accountName = (id?: string) => accounts.find((a) => a.id === id)?.name ?? '';
  const cardName = (id?: string) => cards.find((c) => c.id === id)?.name ?? 'カード';
  const kindLabel = (k: RecurrenceRule['kind']) => k === 'income' ? '収入' : k === 'expense' ? '支出' : '振替';
  const adjustLabel = (r: RecurrenceRule) => r.businessDayAdjustment === 'previous' ? '前営業日'
    : r.businessDayAdjustment === 'next' ? '翌営業日' : 'ずらさない';
  const currentAmount = (r: RecurrenceRule) => {
    const sorted = [...r.amounts].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
    const applicable = sorted.filter((a) => a.effectiveFrom <= todayIso());
    return (applicable[applicable.length - 1] ?? sorted[0])?.amountYen ?? 0;
  };
  const back = (
    <button className="btn ghost" onClick={() => setMode('list')}>← 一覧に戻る</button>
  );

  if (mode === 'create') {
    return (<>{back}
      <RuleForm accounts={accounts} cards={cards} demoMode={demoMode} notify={notify}
        onGenerated={onGenerated} onReload={onReload} /></>);
  }
  if (mode === 'revise') {
    const target = rules.find((r) => r.id === targetRuleId);
    return (<>{back}
      {target && <RuleEdit key={target.id} rule={target} accounts={accounts} cards={cards} demoMode={demoMode}
        notify={notify} onReload={onReload} />}
      <AmountRevision key={`amount-${targetRuleId}`} txs={txs} demoMode={demoMode} notify={notify}
        initialRuleId={targetRuleId}
        onReplaceTxs={onReplaceTxs} onReload={onReload} /></>);
  }
  if (mode === 'terminate') {
    return (<>{back}
      <RuleTermination key={targetRuleId} txs={txs} demoMode={demoMode} notify={notify}
        initialRuleId={targetRuleId}
        onReplaceTxs={onReplaceTxs} onReload={onReload} /></>);
  }
  return (
    <>
      <header className="top">
        <div><h1>定期ルール</h1><div className="sub">登録済み {rules.length}件</div></div>
        <button className="icon-btn primary" aria-label="定期ルールを登録" title="定期ルールを登録"
          onClick={() => setMode('create')}><PlusIcon /></button>
      </header>
      {demoMode && <p className="sub">デモモードでは登録済みルールの一覧は表示されません。</p>}
      {!demoMode && loaded && rules.length === 0 && (
        <section className="card"><p className="sub">まだ定期ルールが登録されていません。右上の＋から登録してください。</p></section>
      )}
      {rules.map((r) => (
        <section key={r.id} className="card rule-row">
          <div className="rule-main">
            <b>{r.name}</b>
            <span className="sub">
              {kindLabel(r.kind)}・{r.cardId ? `カード払い：${cardName(r.cardId)}` : accountName(r.accountId ?? r.fromAccountId)}
              {r.kind === 'transfer' ? ` → ${accountName(r.toAccountId)}` : ''}
              ・{r.intervalMonths === 12
                ? `毎年${Number(r.startDate.slice(5, 7))}月${r.isMonthEnd ? '末日' : `${r.dayOfMonth}日`}`
                : `毎月${r.isMonthEnd ? '末日' : `${r.dayOfMonth}日`}`}（{adjustLabel(r)}）
              ・{r.startDate}開始
              {r.maxOccurrences ? `・全${r.maxOccurrences}回` : ''}
              {r.endDate ? `・${r.endDate}終了` : ''}
              {!r.isActive ? '・無効' : ''}
            </span>
          </div>
          <b className="amt">{yen(currentAmount(r))}</b>
          <button className="icon-btn" aria-label={`${r.name}を編集`} title="編集（基本設定＋金額改定）"
            onClick={() => { setTargetRuleId(r.id); setMode('revise'); }}><PencilIcon /></button>
          <button className="icon-btn danger" aria-label={`${r.name}の未来分を一括削除`} title="未来分を一括削除"
            onClick={() => { setTargetRuleId(r.id); setMode('terminate'); }}><TrashIcon /></button>
        </section>
      ))}
    </>
  );
}

function RuleEdit({ rule, accounts, cards, demoMode, notify, onReload }: {
  rule: RecurrenceRule; accounts: Account[]; cards: Card[]; demoMode: boolean;
  notify: (m: string) => void; onReload: () => Promise<void>;
}) {
  const [name, setName] = useState(rule.name);
  const [kind, setKind] = useState(rule.kind);
  const [payTarget, setPayTarget] = useState<'account' | 'card'>(rule.cardId ? 'card' : 'account');
  const [cardId, setCardId] = useState(rule.cardId ?? cards[0]?.id ?? '');
  const isCardPaymentRule = cards.some((c) => c.recurrenceRuleId === rule.id);
  const [accountId, setAccountId] = useState(rule.accountId ?? accounts[0]?.id ?? '');
  const [fromAccountId, setFromAccountId] = useState(rule.fromAccountId ?? accounts[0]?.id ?? '');
  const [toAccountId, setToAccountId] = useState(rule.toAccountId ?? accounts[1]?.id ?? accounts[0]?.id ?? '');
  const [dayOfMonth, setDayOfMonth] = useState(String(rule.isMonthEnd ? 31 : rule.dayOfMonth));
  const [adjustment, setAdjustment] = useState(rule.businessDayAdjustment);
  const [startDate, setStartDate] = useState(rule.startDate);
  const [maxOccurrences, setMaxOccurrences] = useState(rule.maxOccurrences ? String(rule.maxOccurrences) : '');
  const [defaultStatus, setDefaultStatus] = useState<'forecast' | 'confirmed'>(rule.defaultStatus === 'confirmed' ? 'confirmed' : 'forecast');
  const [intervalMonths, setIntervalMonths] = useState(rule.intervalMonths === 12 ? 12 : 1);
  const [preview, setPreview] = useState<{
    changedCount: number; protectedCount: number; recreatedCount: number;
    changes: { oldDate: string; newDate: string }[];
  } | null>(null);
  const body = {
    name, kind, accountId, fromAccountId, toAccountId,
    cardId: kind === 'expense' && payTarget === 'card' && !isCardPaymentRule ? cardId : null,
    dayOfMonth: Number(dayOfMonth), businessDayAdjustment: adjustment,
    startDate, maxOccurrences: maxOccurrences === '' ? null : Number(maxOccurrences), defaultStatus, intervalMonths,
  };
  const valid = Boolean(name.trim()) && Number(dayOfMonth) >= 1 && Number(dayOfMonth) <= 31
    && /^\d{4}-\d{2}-\d{2}$/.test(startDate)
    && (kind !== 'expense' || payTarget !== 'card' || isCardPaymentRule || Boolean(cardId))
    && (kind !== 'transfer' || (fromAccountId && toAccountId && fromAccountId !== toAccountId));
  const touch = () => setPreview(null);
  return (
    <section className="card narrow">
      <h2>基本設定の編集：{rule.name}</h2>
      <p className="sub">
        発生日や休日ずれを変えると、未来分の予定を作り直します。
        過去分・実績・確定・個別上書きした回は変更されません。発生日31日は月末扱いです。
      </p>
      <div className="field"><label>名前</label>
        <input value={name} onChange={(e) => { setName(e.target.value); touch(); }} /></div>
      <div className="field"><label>種別</label>
        <select value={kind} onChange={(e) => { setKind(e.target.value as RecurrenceRule['kind']); touch(); }}>
          <option value="income">収入</option><option value="expense">支出</option><option value="transfer">振替</option>
        </select></div>
      {kind === 'transfer' ? (<>
        <div className="field"><label>振替元口座</label>
          <select value={fromAccountId} onChange={(e) => { setFromAccountId(e.target.value); touch(); }}>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select></div>
        <div className="field"><label>振替先口座</label>
          <select value={toAccountId} onChange={(e) => { setToAccountId(e.target.value); touch(); }}>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select></div>
      </>) : (<>
        {kind === 'expense' && !isCardPaymentRule && (
          <div className="field"><label>支払い方法</label>
            <select value={payTarget} onChange={(e) => { setPayTarget(e.target.value as 'account' | 'card'); touch(); }}>
              <option value="account">口座から支払う</option>
              <option value="card">カードで支払う（定期利用としてカード消込に積み上げる）</option>
            </select></div>
        )}
        {isCardPaymentRule && (
          <p className="sub">このルールはカード支払いそのものです。金額は「変動分の見込み＋定期分」から自動計算されます。</p>
        )}
        {kind === 'expense' && payTarget === 'card' && !isCardPaymentRule ? (
          <div className="field"><label>支払うカード</label>
            <select value={cardId} onChange={(e) => { setCardId(e.target.value); touch(); }}>
              {cards.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select></div>
        ) : (
          <div className="field"><label>口座</label>
            <select value={accountId} onChange={(e) => { setAccountId(e.target.value); touch(); }}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select></div>
        )}
      </>)}
      <div className="field"><label>頻度</label>
        <select value={intervalMonths} onChange={(e) => { setIntervalMonths(Number(e.target.value)); touch(); }}>
          <option value={1}>毎月</option>
          <option value={12}>毎年（開始日の月）</option>
        </select></div>
      <div className="field"><label>{intervalMonths === 12 ? '発生日（毎年、開始日の月の○日。31日は月末）' : '発生日（毎月○日、31日は月末）'}</label>
        <input inputMode="numeric" value={dayOfMonth} onChange={(e) => { setDayOfMonth(e.target.value); touch(); }} /></div>
      <div className="field"><label>休日ずれ</label>
        <select value={adjustment} onChange={(e) => { setAdjustment(e.target.value as RecurrenceRule['businessDayAdjustment']); touch(); }}>
          <option value="previous">前営業日</option>
          <option value="next">翌営業日</option>
          <option value="none">ずらさない</option>
        </select></div>
      <div className="field"><label>開始日</label>
        <input type="date" value={startDate} onChange={(e) => { setStartDate(e.target.value); touch(); }} /></div>
      <div className="field"><label>金額の状態</label>
        <select value={defaultStatus} onChange={(e) => { setDefaultStatus(e.target.value as 'forecast' | 'confirmed'); touch(); }}>
          <option value="forecast">未確定（見込み）</option>
          <option value="confirmed">確定</option>
        </select></div>
      <div className="field"><label>全回数（空欄＝回数指定なし）</label>
        <input inputMode="numeric" value={maxOccurrences} onChange={(e) => { setMaxOccurrences(e.target.value); touch(); }} /></div>
      <button className="btn ghost" disabled={!valid || demoMode} onClick={async () => {
        setPreview(await apiSend(`/api/recurrence-rules/${rule.id}/update-preview`, 'POST', body));
      }}>プレビュー</button>
      {preview && (
        <div>
          <div className="row"><span>日付が変わる未来の予定</span><b>{preview.changedCount}件</b></div>
          <div className="row"><span>保護されて変わらない予定</span><b>{preview.protectedCount}件</b></div>
          {preview.changes.map((ch, i) => (
            <div key={i} className="row stack-mobile"><span>{ch.oldDate}</span><b className="amt">→ {ch.newDate}</b></div>
          ))}
          <button className="btn wide" onClick={async () => {
            const result = await apiSend<{ changedCount: number; protectedCount: number }>(
              `/api/recurrence-rules/${rule.id}`, 'PUT', body);
            await onReload();
            notify(`基本設定を保存しました：日付が変わる予定${result.changedCount}件、保護${result.protectedCount}件。`);
            setPreview(null);
          }}>この内容で保存する</button>
        </div>
      )}
    </section>
  );
}

function RuleForm({ accounts, cards, demoMode, notify, onGenerated, onReload }: {
  accounts: Account[]; cards: Card[]; demoMode: boolean; notify: (m: string) => void;
  onGenerated: (rows: Transaction[]) => void; onReload: () => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'income' | 'expense'>('expense');
  const [accountId, setAccountId] = useState(accounts[0]?.id);
  const [amount, setAmount] = useState('');
  const [day, setDay] = useState('27');
  const [adjustment, setAdjustment] = useState<'none' | 'previous' | 'next'>('next');
  const [startDate, setStartDate] = useState(todayIso());
  const [maxOccurrences, setMaxOccurrences] = useState('');
  const [payMethod, setPayMethod] = useState<'account' | 'card_charge' | 'card_payment'>('account');
  const [chargeCardId, setChargeCardId] = useState(cards[0]?.id ?? '');
  const [defaultStatus, setDefaultStatus] = useState<'forecast' | 'confirmed'>('forecast');
  const [intervalMonths, setIntervalMonths] = useState(1);
  const [closingDay, setClosingDay] = useState('15');
  const [paymentOffset, setPaymentOffset] = useState('1');
  const cardMode = kind === 'expense' && payMethod === 'card_payment';
  const chargeMode = kind === 'expense' && payMethod === 'card_charge';
  return (
    <>
      <header className="top"><div><h1>定期ルール</h1><div className="sub">登録すると36か月分の予定を実体化します。個別回だけ後から上書きできます。</div></div></header>
      <section className="card narrow">
        <div className="field"><label>名前</label><input value={name} onChange={(e) => setName(e.target.value)} placeholder="例：住宅ローン" /></div>
        <div className="field"><label>種別</label>
          <select value={kind} onChange={(e) => setKind(e.target.value as 'income' | 'expense')}>
            <option value="expense">支出</option><option value="income">収入</option>
          </select></div>
        {kind === 'expense' && (
          <div className="field"><label>支払い方法</label>
            <select value={payMethod} onChange={(e) => setPayMethod(e.target.value as typeof payMethod)}>
              <option value="account">口座から支払う</option>
              <option value="card_charge">カードで支払う（NISA積立・サブスクなど定期利用）</option>
              <option value="card_payment">カード支払いそのもの（カードを新規登録）</option>
            </select></div>
        )}
        {chargeMode ? (
          <div className="field"><label>支払うカード</label>
            <select value={chargeCardId} onChange={(e) => setChargeCardId(e.target.value)}>
              {cards.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              {cards.length === 0 && <option value="">（カードが未登録です）</option>}
            </select></div>
        ) : (
          <div className="field"><label>{cardMode ? '引き落とし口座' : '口座'}</label>
            <select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select></div>
        )}
        {chargeMode && (
          <p className="sub">
            銀行口座の入出金には出ず、カード消込の定期分に積み上がります。
            支払い見込み（変動分＋定期分）と日別残高のカード支払いに反映されます。
            実績が入ったら、カード消込で「定期の金額を確定させる」を選んで消し込めます。
            今の変動分の見込み額にこの定期分が含まれている場合は、登録後にカード消込で
            変動分の見込み額をその分だけ下げてください（下げないと二重に積み上がります）。
          </p>
        )}
        <div className="field"><label>{cardMode ? '変動分の見込み額（毎月）' : chargeMode ? '毎回の利用額' : '金額'}</label><input inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} /></div>
        {!cardMode && (
          <div className="field"><label>頻度</label>
            <select value={intervalMonths} onChange={(e) => setIntervalMonths(Number(e.target.value))}>
              <option value={1}>毎月</option>
              <option value={12}>毎年○月○日（ボーナス払いなど）</option>
            </select></div>
        )}
        <div className="field"><label>{cardMode ? '支払日（毎月）' : chargeMode ? '利用日（毎月）' : intervalMonths === 12 ? '発生日（毎年、開始日の月の○日。31日は月末）' : '毎月の発生日'}</label><input inputMode="numeric" value={day} onChange={(e) => setDay(e.target.value)} /></div>
        {intervalMonths === 12 && !cardMode && (
          <p className="sub">開始日の月が毎年の発生月になります。例：開始日2027-01-27・発生日27日なら、毎年1月27日に発生します。金額はその回に上乗せする分だけを入れてください。</p>
        )}
        {cardMode && (
          <>
            <div className="field"><label>締め日</label>
              <input inputMode="numeric" value={closingDay} onChange={(e) => setClosingDay(e.target.value)} placeholder="例：15" /></div>
            <div className="field"><label>支払月（締め月から）</label>
              <select value={paymentOffset} onChange={(e) => setPaymentOffset(e.target.value)}>
                <option value="0">当月</option><option value="1">翌月</option><option value="2">翌々月</option>
              </select></div>
            <p className="sub">
              利用予定金額は「変動分の見込み額＋定期分（カードで支払う定期利用）」の積み上げです。
              ここで入れるのは変動分だけです。
            </p>
          </>
        )}
        <div className="field"><label>休日ずれ</label>
          <select value={adjustment} onChange={(e) => setAdjustment(e.target.value as typeof adjustment)}>
            <option value="previous">前営業日</option><option value="next">翌営業日</option><option value="none">ずらさない</option>
          </select></div>
        <div className="field"><label>開始日</label><input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} /></div>
        <div className="field"><label>金額の状態</label>
          <select value={defaultStatus} onChange={(e) => setDefaultStatus(e.target.value as 'forecast' | 'confirmed')}>
            <option value="forecast">未確定（見込み）</option>
            <option value="confirmed">確定（分割払いなど金額が決まっているもの）</option>
          </select></div>
        <div className="field"><label>全回数（分割支払いのみ、任意）</label><input inputMode="numeric" value={maxOccurrences} onChange={(e) => setMaxOccurrences(e.target.value)} /></div>
        <button className="btn wide" disabled={!name || !amount || (chargeMode ? !chargeCardId : !accountId) || (cardMode && !closingDay)} onClick={async () => {
          const rule = {
            id: `local-rule-${Date.now()}`, name, kind, accountId,
            cardId: chargeMode ? chargeCardId : undefined,
            intervalMonths: cardMode ? 1 : intervalMonths,
            dayOfMonth: Number(day), startDate, businessDayAdjustment: adjustment,
            defaultStatus, isActive: true,
            maxOccurrences: maxOccurrences ? Number(maxOccurrences) : undefined,
            amounts: [{ effectiveFrom: startDate, amountYen: parseYen(amount) }],
          };
          if (!demoMode) {
            let created: { id: string };
            try {
              created = await apiSend<{ id: string }>('/api/recurrence-rules', 'POST', rule);
            } catch (e) {
              notify(e instanceof Error ? e.message : '登録できませんでした。');
              return;
            }
            const result = await apiSend<{ created: number }>(`/api/recurrence-rules/${created.id}/generate`, 'POST', { horizonMonths: 36 });
            if (cardMode) {
              try {
                await apiSend('/api/cards', 'POST', {
                  name, paymentAccountId: accountId,
                  closingDay: Number(closingDay), paymentDay: Number(day),
                  paymentMonthOffset: Number(paymentOffset),
                  businessDayAdjustment: adjustment,
                  defaultPlannedYen: parseYen(amount),
                  recurrenceRuleId: created.id,
                });
              } catch (e) {
                await onReload();
                notify(`定期ルールは登録しましたが、カード登録に失敗しました：${e instanceof Error ? e.message : ''} カード消込画面の「既存の定期ルールにカード条件を付ける」から登録できます。`);
                return;
              }
              await onReload();
              notify(`定期ルールとカード「${name}」を登録し、${result.created}件の支払い予定を生成しました。カード消込画面で明細を消し込めます。`);
              return;
            }
            await onReload();
            notify(chargeMode
              ? `定期ルール「${name}」をカード払いで登録しました。カード消込の定期分に積み上がり、支払い見込みと日別残高のカード支払いに反映されています。`
              : `定期ルールを登録し、${result.created}件の予定を生成しました。日別残高と36か月に反映されています。`);
          } else if (chargeMode) {
            notify('カード払いの定期ルールはデモモードでは保存されません。');
          } else {
            const occ = generateOccurrences(rule, addMonths(todayIso(), 36));
            onGenerated(occ.map((o, i) => occurrenceToTransaction(rule, o, `local-${Date.now()}-${i}`)));
            notify(cardMode
              ? `定期ルールを登録し、${occ.length}件の予定を生成しました（デモのためカード登録は保存されません）。`
              : `定期ルールを登録し、${occ.length}件の予定を生成しました（デモ）。`);
          }
        }}>登録して36か月分を生成</button>
      </section>
    </>
  );
}

const PROTECTION_LABELS = { past: '過去', actual: '実績', confirmed: '確定', overridden: '個別上書き' } as const;

/** Rule choices for the revision / termination forms (API list, or derived from demo rows). */
function useRecurrenceRuleOptions(txs: Transaction[], demoMode: boolean) {
  const demoRules = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of txs) if (t.recurrenceRuleId) map.set(t.recurrenceRuleId, t.name);
    return [...map].map(([id, name]) => ({ id, name, cardId: undefined as string | undefined }));
  }, [txs]);
  const [apiRules, setApiRules] = useState<{ id: string; name: string; cardId?: string }[]>([]);
  const loadRules = async () => {
    try {
      const rules = await apiGet<RecurrenceRule[]>('/api/recurrence-rules');
      // Terminated rules (end date already passed, all future rows deleted)
      // are not offered as targets for revision / termination.
      setApiRules(rules
        .filter((r) => r.isActive && (!r.endDate || r.endDate >= todayIso()))
        .map((r) => ({ id: r.id, name: r.name, cardId: r.cardId })));
    } catch { /* keep current list */ }
  };
  useEffect(() => { if (!demoMode) void loadRules(); }, [demoMode]);
  return { rules: demoMode ? demoRules : apiRules, loadRules };
}

function AmountRevision({ txs, demoMode, notify, onReplaceTxs, onReload, initialRuleId }: {
  txs: Transaction[]; demoMode: boolean; notify: (m: string) => void; initialRuleId?: string;
  onReplaceTxs: (rows: Transaction[]) => void; onReload: () => Promise<void>;
}) {
  const { rules, loadRules } = useRecurrenceRuleOptions(txs, demoMode);
  const [ruleId, setRuleId] = useState(initialRuleId ?? '');
  const selectedRuleId = rules.some((r) => r.id === ruleId) ? ruleId : (rules[0]?.id ?? '');
  const [effectiveFrom, setEffectiveFrom] = useState(addMonths(todayIso(), 6));
  const [amount, setAmount] = useState('');
  const [preview, setPreview] = useState<AmountRevisionResult | null>(null);
  const amountYen = parseYen(amount);
  const valid = Boolean(selectedRuleId) && /^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)
    && Number.isInteger(amountYen) && amountYen >= 1;

  function demoPreview(): AmountRevisionPreview {
    const pseudoRule: RecurrenceRule = {
      id: selectedRuleId, name: '', kind: 'expense', intervalMonths: 1, dayOfMonth: 1,
      startDate: effectiveFrom, businessDayAdjustment: 'none', defaultStatus: 'forecast',
      isActive: true, amounts: [],
    };
    return previewAmountRevision(pseudoRule, txs, effectiveFrom, amountYen, todayIso());
  }

  return (
    <section className="card narrow">
      <h2>金額改定（未来分を一括上書き）</h2>
      <p className="sub">
        給与の評価改定や住宅ローンの金利変更など、適用開始日以降に生成済みの予定を新しい金額で一括上書きします。
        過去分・実績・確定・個別上書きした回は変更されません。
        カードで支払う定期利用（NISA積立など）では、適用開始日以降の定期分と支払い見込みが新しい金額で積み上がります。
        カード支払いそのもののルールでは、新しい金額は支払い合計として扱い、定期分を引いた分が変動分の見込みになります。
      </p>
      <div className="field"><label>対象ルール</label>
        <select value={selectedRuleId} onChange={(e) => { setRuleId(e.target.value); setPreview(null); }}>
          {rules.length === 0 && <option value="">（ルールがありません）</option>}
          {rules.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select></div>
      {!demoMode && <button className="btn ghost" onClick={() => void loadRules()}>ルール一覧を再読み込み</button>}
      <div className="field"><label>適用開始日（この日以降の名目日が対象）</label>
        <input type="date" value={effectiveFrom} onChange={(e) => { setEffectiveFrom(e.target.value); setPreview(null); }} /></div>
      <div className="field"><label>新しい金額</label>
        <input inputMode="numeric" value={amount} onChange={(e) => { setAmount(e.target.value); setPreview(null); }} placeholder="例：320000" /></div>
      <button className="btn ghost" disabled={!valid} onClick={async () => {
        if (demoMode) { setPreview(demoPreview()); return; }
        setPreview(await apiSend<AmountRevisionResult>(
          `/api/recurrence-rules/${selectedRuleId}/amounts/preview`, 'POST', { effectiveFrom, amountYen }));
      }}>プレビュー</button>
      {preview && (
        <div>
          <div className="row"><span>金額が変わる予定</span><b>{preview.changedCount}件</b></div>
          <div className="row"><span>保護されて変わらない予定</span><b>{preview.protectedCount}件</b></div>
          <p className="sub">
            内訳：{Object.entries(preview.protectedBreakdown)
              .map(([k, n]) => `${PROTECTION_LABELS[k as keyof typeof PROTECTION_LABELS]} ${n}件`).join(' / ')}
            {preview.unchangedCount > 0 ? ` / 同額のため変更なし ${preview.unchangedCount}件` : ''}
          </p>
          {preview.changes.slice(0, 5).map((ch) => (
            <div key={ch.transactionId} className="row stack-mobile">
              <span>{ch.nominalDate}</span>
              <b className="amt">{yen(ch.oldAmountYen)} → {yen(ch.newAmountYen)}</b>
            </div>
          ))}
          {preview.changes.length > 5 && <p className="sub">ほか {preview.changes.length - 5}件</p>}
          {preview.cardSync && (
            <p className="sub">
              カード「{preview.cardSync.cardName}」の変動分の見込み額が更新されます
              （{yen(preview.cardSync.oldPlannedYen)} → {yen(preview.cardSync.newPlannedYen)}。
              支払い合計{yen(preview.cardSync.totalYen ?? 0)}から定期分{yen(preview.cardSync.recurringYen ?? 0)}を引いた分です
              {preview.cardSync.updatedCycleCount > 0
                ? `、現在周期を含む${preview.cardSync.updatedCycleCount}周期分` : '、次回周期から'}）。
            </p>
          )}
          <button className="btn wide" disabled={preview.changedCount === 0
            && !rules.find((r) => r.id === selectedRuleId)?.cardId
            && !(preview.cardSync && preview.cardSync.oldPlannedYen !== preview.cardSync.newPlannedYen)} onClick={async () => {
            if (demoMode) {
              const result = reviseTransactionAmounts(txs, selectedRuleId, effectiveFrom, amountYen, todayIso());
              onReplaceTxs(result.transactions);
              notify(`金額改定を適用しました（デモ）：${result.changedCount}件を上書き、${result.protectedCount}件は保護されました。`);
            } else {
              const result = await apiSend<AmountRevisionResult & { created: number }>(
                `/api/recurrence-rules/${selectedRuleId}/amounts`, 'POST', { effectiveFrom, amountYen });
              await onReload();
              notify(`金額改定を適用しました：${result.changedCount}件を上書き、${result.protectedCount}件は保護されました。`
                + (result.cardSync ? `カード「${result.cardSync.cardName}」の変動分の見込み額を${yen(result.cardSync.newPlannedYen)}に更新しました。` : ''));
            }
            setPreview(null);
          }}>この内容で適用する</button>
        </div>
      )}
    </section>
  );
}

function RuleTermination({ txs, demoMode, notify, onReplaceTxs, onReload, initialRuleId }: {
  txs: Transaction[]; demoMode: boolean; notify: (m: string) => void; initialRuleId?: string;
  onReplaceTxs: (rows: Transaction[]) => void; onReload: () => Promise<void>;
}) {
  const { rules, loadRules } = useRecurrenceRuleOptions(txs, demoMode);
  const [ruleId, setRuleId] = useState(initialRuleId ?? '');
  const selectedRuleId = rules.some((r) => r.id === ruleId) ? ruleId : (rules[0]?.id ?? '');
  const [fromDate, setFromDate] = useState(todayIso());
  const [preview, setPreview] = useState<TerminationPreview | null>(null);
  const valid = Boolean(selectedRuleId) && /^\d{4}-\d{2}-\d{2}$/.test(fromDate);

  return (
    <section className="card narrow">
      <h2>未来分を一括削除（終了）</h2>
      <p className="sub">
        住宅ローンを一括返済した場合など、削除開始日以降に生成済みの予定を一括削除してルールを終了します。
        過去分・実績・確定・個別上書きした回は削除されません。
        一括返済そのものの支出は、ここでは登録されないため「入出金入力」で別途登録してください。
      </p>
      <div className="field"><label>対象ルール</label>
        <select value={selectedRuleId} onChange={(e) => { setRuleId(e.target.value); setPreview(null); }}>
          {rules.length === 0 && <option value="">（ルールがありません）</option>}
          {rules.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select></div>
      {!demoMode && <button className="btn ghost" onClick={() => void loadRules()}>ルール一覧を再読み込み</button>}
      <div className="field"><label>削除開始日（この日以降の名目日が対象）</label>
        <input type="date" value={fromDate} onChange={(e) => { setFromDate(e.target.value); setPreview(null); }} /></div>
      <button className="btn ghost" disabled={!valid} onClick={async () => {
        if (demoMode) { setPreview(previewTermination(selectedRuleId, txs, fromDate, todayIso())); return; }
        setPreview(await apiSend<TerminationPreview>(
          `/api/recurrence-rules/${selectedRuleId}/terminate/preview`, 'POST', { fromDate }));
      }}>プレビュー</button>
      {preview && (
        <div>
          <div className="row"><span>削除される予定</span><b>{preview.deleteCount}件</b></div>
          <div className="row"><span>削除される合計金額</span><b>{yen(preview.totalAmountYen)}</b></div>
          {preview.firstNominalDate && (
            <div className="row"><span>対象期間（名目日）</span>
              <b>{preview.firstNominalDate} 〜 {preview.lastNominalDate}</b></div>
          )}
          <div className="row"><span>保護されて残る予定</span><b>{preview.protectedCount}件</b></div>
          <p className="sub">
            内訳：{Object.entries(preview.protectedBreakdown)
              .map(([k, n]) => `${PROTECTION_LABELS[k as keyof typeof PROTECTION_LABELS]} ${n}件`).join(' / ')}
          </p>
          {preview.targets.slice(0, 5).map((t) => (
            <div key={t.transactionId} className="row stack-mobile">
              <span>{t.nominalDate}</span>
              <b className="amt">{yen(t.amountYen)}</b>
            </div>
          ))}
          {preview.targets.length > 5 && <p className="sub">ほか {preview.targets.length - 5}件</p>}
          <p className="sub">
            適用するとルールの終了日が {preview.endDate} になり、36か月補充や再生成でも削除分は復活しません。
          </p>
          <button className="btn wide" onClick={async () => {
            if (demoMode) {
              const result = terminateTransactions(txs, selectedRuleId, fromDate, todayIso());
              onReplaceTxs(result.transactions);
              notify(`未来分を一括削除しました（デモ）：${result.deletedCount}件（合計${yen(result.totalAmountYen)}）を削除、${result.protectedCount}件は保護されました。`);
            } else {
              const result = await apiSend<TerminationPreview & { deletedCount: number }>(
                `/api/recurrence-rules/${selectedRuleId}/terminate`, 'POST', { fromDate });
              await onReload();
              notify(`未来分を一括削除しました：${result.deletedCount}件（合計${yen(result.totalAmountYen)}）を削除、${result.protectedCount}件は保護されました。ルールの終了日は ${result.endDate} です。`);
            }
            setPreview(null);
          }}>この内容で一括削除する</button>
        </div>
      )}
    </section>
  );
}

function AccountManager({ accounts, demoMode, notify, onChange, onReload }: {
  accounts: Account[]; demoMode: boolean; notify: (m: string) => void;
  onChange: (a: Account[]) => void; onReload: () => Promise<void>;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [baseDate, setBaseDate] = useState(todayIso());
  const [baseBalance, setBaseBalance] = useState('');
  const [minimum, setMinimum] = useState('0');
  const reset = () => { setEditingId(null); setName(''); setBaseDate(todayIso()); setBaseBalance(''); setMinimum('0'); };
  const startEdit = (a: Account) => {
    setEditingId(a.id); setName(a.name); setBaseDate(a.baseDate);
    setBaseBalance(String(a.baseBalanceYen)); setMinimum(String(a.minimumBalanceYen));
  };
  return (
    <>
      <header className="top"><div><h1>口座管理</h1>
        <div className="sub">銀行口座と初期残高（基準日時点の残高）を登録します。残高見込みは基準残高に入出金予定を積み上げて計算します。</div></div></header>
      <section className="card">
        <h2>登録済み口座</h2>
        {accounts.map((a) => (
          <div key={a.id} className="row stack-mobile">
            <span><b>{a.name}</b><br />
              <span className="sub">基準日 {a.baseDate}／初期残高 {yen(a.baseBalanceYen)}／最低残高 {yen(a.minimumBalanceYen)}</span></span>
            <button className="btn" onClick={() => startEdit(a)}>編集</button>
          </div>
        ))}
        {accounts.length === 0 && <div className="sub">口座がまだありません。下のフォームから登録してください。</div>}
      </section>
      <section className="card narrow">
        <h2>{editingId ? '口座を編集' : '口座を追加'}</h2>
        <div className="field"><label>銀行名・口座名</label>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="例：楽天銀行" /></div>
        <div className="field"><label>基準日（初期残高の日付）</label>
          <input type="date" value={baseDate} onChange={(e) => setBaseDate(e.target.value)} /></div>
        <div className="field"><label>初期残高（基準日の終わり時点）</label>
          <input inputMode="numeric" value={baseBalance} onChange={(e) => setBaseBalance(e.target.value)} placeholder="例：500000" /></div>
        <div className="field"><label>最低残高（下回ると警告・通知）</label>
          <input inputMode="numeric" value={minimum} onChange={(e) => setMinimum(e.target.value)} /></div>
        <button className="btn wide" disabled={!name.trim() || !baseDate || baseBalance === ''} onClick={async () => {
          const body = {
            name: name.trim(), baseDate, baseBalanceYen: parseYen(baseBalance),
            minimumBalanceYen: parseYen(minimum || '0'),
            displayOrder: editingId ? (accounts.find((a) => a.id === editingId)?.displayOrder ?? 0) : accounts.length,
            isActive: true,
          };
          if (!demoMode) {
            try {
              if (editingId) await apiSend(`/api/accounts/${editingId}`, 'PUT', body);
              else await apiSend('/api/accounts', 'POST', body);
            } catch (e) { notify(e instanceof Error ? e.message : '登録できませんでした。'); return; }
            await onReload();
          } else if (editingId) {
            onChange(accounts.map((a) => a.id === editingId ? { ...a, ...body } : a));
          } else {
            onChange([...accounts, { id: `local-acc-${Date.now()}`, ...body }]);
          }
          notify(editingId ? `「${body.name}」を更新しました。` : `「${body.name}」を登録しました。日別残高と36か月に反映されます。`);
          reset();
        }}>{editingId ? '更新する' : '登録する'}</button>
        {editingId && <button className="btn wide" onClick={reset}>編集をやめる</button>}
      </section>
    </>
  );
}

const HOLIDAY_RULE_TYPE_LABELS: Record<HolidayRuleType, string> = {
  fixed: '固定日（毎年○月○日）',
  nth_weekday: '第○曜日（○月の第□△曜日）',
  last_weekday: '最終○曜日（○月の最終△曜日）',
  specific_date: '特定日（その日だけ）',
};

/**
 * 休日条件のメンテナンス画面。組み込みの日本の祝日は読み取り専用で、
 * 追加ルールと例外だけを登録・編集・削除できる。変更後はサーバー側で
 * 未来分が再生成されるため、取引一覧も再取得して日別残高へ反映する。
 */
function HolidayManager({ demoMode, notify, onChanged }: {
  demoMode: boolean; notify: (m: string) => void; onChanged: () => Promise<void>;
}) {
  const [rules, setRules] = useState<HolidayRule[]>([]);
  const [exceptions, setExceptions] = useState<HolidayException[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [year, setYear] = useState(Number(todayIso().slice(0, 4)));
  const [preview, setPreview] = useState<HolidayEntry[]>(() => holidayListForYear(Number(todayIso().slice(0, 4))));
  // Rule form
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [ruleType, setRuleType] = useState<HolidayRuleType>('fixed');
  const [month, setMonth] = useState('1');
  const [day, setDay] = useState('1');
  const [weekdayInput, setWeekdayInput] = useState('1');
  const [nth, setNth] = useState('1');
  const [specificDate, setSpecificDate] = useState('');
  const [validFromYear, setValidFromYear] = useState('');
  const [validToYear, setValidToYear] = useState('');
  const [isActive, setIsActive] = useState(true);
  // Exception form
  const [exDate, setExDate] = useState('');
  const [exType, setExType] = useState<HolidayException['exceptionType']>('add_holiday');
  const [exName, setExName] = useState('');

  async function loadPreview(y: number) {
    if (demoMode) { setPreview(holidayListForYear(y)); return; }
    const res = await apiGet<{ year: number; holidays: HolidayEntry[] }>(`/api/holidays?year=${y}`);
    setPreview(res.holidays);
  }
  async function loadAll(y = year) {
    const [r, ex] = await Promise.all([
      apiGet<HolidayRule[]>('/api/holiday-rules'),
      apiGet<HolidayException[]>('/api/holiday-exceptions'),
    ]);
    setRules(r); setExceptions(ex); setLoaded(true);
    await loadPreview(y);
  }
  useEffect(() => {
    if (!demoMode) void loadAll().catch(() => notify('休日条件を読み込めませんでした。'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [demoMode]);

  /** After a change the server regenerated future rows: reload both sides. */
  async function afterChange(message: string) {
    await loadAll();
    await onChanged();
    notify(`${message}未来の入出金予定を再生成し、日別残高へ反映しました。`);
  }
  const resetForm = () => {
    setEditingId(null); setName(''); setRuleType('fixed'); setMonth('1'); setDay('1');
    setWeekdayInput('1'); setNth('1'); setSpecificDate('');
    setValidFromYear(''); setValidToYear(''); setIsActive(true);
  };
  const startEdit = (r: HolidayRule) => {
    setEditingId(r.id ?? null); setName(r.name); setRuleType(r.ruleType);
    setMonth(String(r.month ?? 1)); setDay(String(r.day ?? 1));
    setWeekdayInput(String(r.weekday ?? 1)); setNth(String(r.nth ?? 1));
    setSpecificDate(r.specificDate ?? '');
    setValidFromYear(r.validFromYear ? String(r.validFromYear) : '');
    setValidToYear(r.validToYear ? String(r.validToYear) : '');
    setIsActive(r.isActive !== false);
  };
  const formRule = (): HolidayRule => ({
    name: name.trim(), ruleType,
    month: ruleType === 'specific_date' ? undefined : Number(month),
    day: ruleType === 'fixed' ? Number(day) : undefined,
    weekday: ruleType === 'nth_weekday' || ruleType === 'last_weekday' ? Number(weekdayInput) : undefined,
    nth: ruleType === 'nth_weekday' ? Number(nth) : undefined,
    specificDate: ruleType === 'specific_date' ? specificDate : undefined,
    validFromYear: validFromYear ? Number(validFromYear) : undefined,
    validToYear: validToYear ? Number(validToYear) : undefined,
    isActive,
  });

  return (
    <>
      <header className="top"><div><h1>休日条件</h1>
        <div className="sub">営業日の判定に使う休日を管理します。変更すると未来の入出金予定が再生成され、日別残高へ反映されます（過去分・実績・確定・個別上書きは変わりません）。</div></div></header>
      {demoMode && (
        <div className="card warn">デモモードのため、組み込みルールと年別プレビューの表示のみです。追加ルール・例外の登録はAPI接続時にできます。</div>
      )}

      <section className="card">
        <h2>組み込みの日本の祝日（読み取り専用）</h2>
        {JAPAN_HOLIDAY_RULES.map((r) => (
          <div key={r.name} className="row stack-mobile">
            <span><b>{r.name}</b></span><span className="sub">{describeHolidayRule(r)}</span>
          </div>
        ))}
        <div className="row stack-mobile"><span><b>春分の日・秋分の日</b></span><span className="sub">毎年の日付を自動計算</span></div>
        <div className="row stack-mobile"><span><b>振替休日</b></span><span className="sub">祝日が日曜日のとき、次の平日を休日にする</span></div>
        <div className="row stack-mobile"><span><b>国民の休日</b></span><span className="sub">平日が祝日に挟まれたとき、その平日を休日にする</span></div>
        <div className="row stack-mobile"><span><b>銀行休業日</b></span><span className="sub">毎年12月31日〜1月3日</span></div>
      </section>

      {!demoMode && (
        <>
          <section className="card">
            <h2>追加ルール</h2>
            <p className="sub">会社の休業日や、特定年だけ変わる祝日（オリンピック年など）を追加できます。有効期間を指定すると、その年だけ適用されます。</p>
            {loaded && rules.length === 0 && <div className="sub">追加ルールはまだありません。下のフォームから登録してください。</div>}
            {rules.map((r) => (
              <div key={r.id} className="row stack-mobile">
                <span><b>{r.name}</b>{r.isActive === false && <span className="badge warnb">無効</span>}<br />
                  <span className="sub">{HOLIDAY_RULE_TYPE_LABELS[r.ruleType]}：{describeHolidayRule(r)}</span></span>
                <span>
                  <button className="btn ghost" onClick={() => startEdit(r)}>編集</button>{' '}
                  <button className="btn ghost" onClick={async () => {
                    try {
                      await apiSend(`/api/holiday-rules/${r.id}`, 'PUT', { ...r, isActive: r.isActive === false });
                    } catch (e) { notify(e instanceof Error ? e.message : '変更できませんでした。'); return; }
                    await afterChange(`「${r.name}」を${r.isActive === false ? '有効' : '無効'}にしました。`);
                  }}>{r.isActive === false ? '有効にする' : '無効にする'}</button>{' '}
                  <button className="btn ghost" onClick={async () => {
                    if (!window.confirm(`追加ルール「${r.name}」を削除しますか？`)) return;
                    try { await apiSend(`/api/holiday-rules/${r.id}`, 'DELETE'); }
                    catch (e) { notify(e instanceof Error ? e.message : '削除できませんでした。'); return; }
                    if (editingId === r.id) resetForm();
                    await afterChange(`「${r.name}」を削除しました。`);
                  }}>削除</button>
                </span>
              </div>
            ))}
          </section>

          <section className="card narrow">
            <h2>{editingId ? '追加ルールを編集' : '追加ルールを登録'}</h2>
            <div className="field"><label>名前</label>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="例：会社休業日" /></div>
            <div className="field"><label>種別</label>
              <select value={ruleType} onChange={(e) => setRuleType(e.target.value as HolidayRuleType)}>
                {(Object.keys(HOLIDAY_RULE_TYPE_LABELS) as HolidayRuleType[]).map((t) => (
                  <option key={t} value={t}>{HOLIDAY_RULE_TYPE_LABELS[t]}</option>
                ))}
              </select></div>
            {ruleType !== 'specific_date' && (
              <div className="field"><label>月</label>
                <select value={month} onChange={(e) => setMonth(e.target.value)}>
                  {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                    <option key={m} value={m}>{m}月</option>
                  ))}
                </select></div>
            )}
            {ruleType === 'fixed' && (
              <div className="field"><label>日</label>
                <input inputMode="numeric" value={day} onChange={(e) => setDay(e.target.value)} placeholder="例：15" /></div>
            )}
            {(ruleType === 'nth_weekday' || ruleType === 'last_weekday') && (
              <div className="field"><label>曜日</label>
                <select value={weekdayInput} onChange={(e) => setWeekdayInput(e.target.value)}>
                  {WEEKDAY_NAMES.map((w, i) => <option key={w} value={i}>{w}曜日</option>)}
                </select></div>
            )}
            {ruleType === 'nth_weekday' && (
              <div className="field"><label>第○（1〜5）</label>
                <select value={nth} onChange={(e) => setNth(e.target.value)}>
                  {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>第{n}</option>)}
                </select></div>
            )}
            {ruleType === 'specific_date' && (
              <div className="field"><label>特定日</label>
                <input type="date" value={specificDate} onChange={(e) => setSpecificDate(e.target.value)} /></div>
            )}
            <div className="field"><label>有効期間 From年（任意）</label>
              <input inputMode="numeric" value={validFromYear} onChange={(e) => setValidFromYear(e.target.value)} placeholder="例：2028" /></div>
            <div className="field"><label>有効期間 To年（任意）</label>
              <input inputMode="numeric" value={validToYear} onChange={(e) => setValidToYear(e.target.value)} placeholder="例：2028" /></div>
            <div className="field"><label className="check-row">
              <input type="checkbox" checked={isActive} onChange={(e) => setIsActive(e.target.checked)} />
              有効にする</label></div>
            <button className="btn wide" onClick={async () => {
              const rule = formRule();
              const error = validateHolidayRule(rule);
              if (error) { notify(error); return; }
              try {
                if (editingId) await apiSend(`/api/holiday-rules/${editingId}`, 'PUT', rule);
                else await apiSend('/api/holiday-rules', 'POST', rule);
              } catch (e) { notify(e instanceof Error ? e.message : '登録できませんでした。'); return; }
              resetForm();
              await afterChange(`「${rule.name}」（${describeHolidayRule(rule)}）を${editingId ? '更新' : '登録'}しました。`);
            }}>{editingId ? '更新する' : '登録する'}</button>
            {editingId && <button className="btn wide" onClick={resetForm}>編集をやめる</button>}
          </section>

          <section className="card">
            <h2>例外（その日だけの変更）</h2>
            <p className="sub">臨時の休日は「休日に追加」、祝日でも営業する日は「営業日に戻す」で登録します。</p>
            {loaded && exceptions.length === 0 && <div className="sub">例外はまだありません。</div>}
            {exceptions.map((ex) => (
              <div key={ex.id} className="row stack-mobile">
                <span><b>{ex.date}（{WEEKDAY_NAMES[weekday(ex.date)]}）</b>{' '}
                  <span className="badge">{ex.exceptionType === 'add_holiday' ? '休日に追加' : '営業日に戻す'}</span><br />
                  <span className="sub">{ex.name ?? ''}</span></span>
                <button className="btn ghost" onClick={async () => {
                  if (!window.confirm(`${ex.date} の例外を削除しますか？`)) return;
                  try { await apiSend(`/api/holiday-exceptions/${ex.id}`, 'DELETE'); }
                  catch (e) { notify(e instanceof Error ? e.message : '削除できませんでした。'); return; }
                  await afterChange(`${ex.date} の例外を削除しました。`);
                }}>削除</button>
              </div>
            ))}
            <div className="field"><label>日付</label>
              <input type="date" value={exDate} onChange={(e) => setExDate(e.target.value)} /></div>
            <div className="field"><label>種別</label>
              <select value={exType} onChange={(e) => setExType(e.target.value as HolidayException['exceptionType'])}>
                <option value="add_holiday">休日に追加</option>
                <option value="make_business_day">営業日に戻す</option>
              </select></div>
            <div className="field"><label>名前（任意）</label>
              <input value={exName} onChange={(e) => setExName(e.target.value)} placeholder="例：臨時休業" /></div>
            <button className="btn wide" onClick={async () => {
              const ex: HolidayException = { date: exDate, exceptionType: exType, name: exName.trim() || undefined };
              const error = validateHolidayException(ex);
              if (error) { notify(error); return; }
              try { await apiSend('/api/holiday-exceptions', 'POST', ex); }
              catch (e) { notify(e instanceof Error ? e.message : '登録できませんでした。'); return; }
              setExDate(''); setExName('');
              await afterChange(`${ex.date} を${exType === 'add_holiday' ? '休日に追加' : '営業日に戻す'}例外として登録しました。`);
            }}>例外を登録する</button>
          </section>
        </>
      )}

      <section className="card">
        <h2>年別プレビュー</h2>
        <p className="sub">組み込み＋追加ルール＋例外＋振替休日・国民の休日・銀行休業日を反映した、その年の休日一覧です。</p>
        <div className="field"><label>年</label>
          <input inputMode="numeric" value={year} onChange={(e) => {
            const y = Number(e.target.value);
            setYear(y);
            if (Number.isInteger(y) && y >= 1900 && y <= 2200) {
              void loadPreview(y).catch(() => notify('プレビューを読み込めませんでした。'));
            }
          }} /></div>
        <div className="sub">{year}年：{preview.length}日</div>
        {preview.map((h) => (
          <div key={h.date} className="row stack-mobile">
            <span>{h.date}（{WEEKDAY_NAMES[weekday(h.date)]}）</span>
            <span><b>{h.name}</b>{h.kind === 'exception' && <span className="badge">例外</span>}</span>
          </div>
        ))}
      </section>
    </>
  );
}

/**
 * Taxes paid by card on fixed months, separate from recurrence rules.
 * Amounts are entered per fiscal year and installment (estimates first,
 * overwritten when the notice arrives). Each installment stacks onto the
 * selected card like a fixed recurring charge in its payment month, so
 * it is debited the following month; no bank row is created for the tax
 * itself.
 */
function TaxView({ demoMode, notify, onReload }: {
  demoMode: boolean; notify: (m: string) => void; onReload: () => Promise<void>;
}) {
  const currentYear = Number(todayIso().slice(0, 4));
  const years = [currentYear - 1, currentYear, currentYear + 1, currentYear + 2, currentYear + 3];
  const [cards, setCards] = useState<Card[]>([]);
  const [cardByKind, setCardByKind] = useState<Partial<Record<TaxKind, string>>>({});
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const key = (kind: TaxKind, fy: number, inst: number) => `${kind}|${fy}|${inst}`;

  useEffect(() => {
    if (demoMode) { setLoaded(true); return; }
    (async () => {
      try {
        const [cardRows, taxes] = await Promise.all([
          apiGet<Card[]>('/api/cards'),
          apiGet<{ settings: TaxSetting[]; payments: TaxPayment[] }>('/api/taxes'),
        ]);
        setCards(cardRows);
        const byKind: Partial<Record<TaxKind, string>> = {};
        for (const def of TAX_KINDS) {
          const setting = taxes.settings.find((s) => s.kind === def.kind);
          // Default to the first card; an explicit 未選択 stays unstacked.
          byKind[def.kind] = setting ? (setting.cardId ?? '') : (cardRows[0]?.id ?? '');
        }
        setCardByKind(byKind);
        const next: Record<string, string> = {};
        for (const p of taxes.payments) next[key(p.kind, p.fiscalYear, p.installment)] = String(p.amountYen);
        setDraft(next);
        setLoaded(true);
      } catch (e) {
        notify(`税金を読み込めませんでした：${e instanceof Error ? e.message : '不明なエラー'}`);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [demoMode]);

  async function save() {
    const payments: { kind: TaxKind; fiscalYear: number; installment: number; amountYen: number | null }[] = [];
    for (const def of TAX_KINDS) {
      for (const fy of years) {
        for (let inst = 1; inst <= def.months.length; inst++) {
          const raw = (draft[key(def.kind, fy, inst)] ?? '').trim();
          if (raw === '') { payments.push({ kind: def.kind, fiscalYear: fy, installment: inst, amountYen: null }); continue; }
          const amount = parseYen(raw);
          if (!Number.isInteger(amount) || amount < 0) {
            notify(`${def.name} ${fy}年度 第${inst}回の金額が読み取れません。数字で入力してください（入力内容は保持されています）。`);
            return;
          }
          payments.push({ kind: def.kind, fiscalYear: fy, installment: inst, amountYen: amount });
        }
      }
    }
    if (demoMode) { notify('デモモードでは税金は保存されません。'); return; }
    setSaving(true);
    try {
      await apiSend('/api/taxes', 'PUT', {
        settings: TAX_KINDS.map((def) => ({ kind: def.kind, cardId: cardByKind[def.kind] || null })),
        payments,
      });
      await onReload();
      notify('税金を保存しました。支払い月のカード定期分に積み上がり、翌月の引き落とし・日別残高・36か月に反映されています。');
    } catch (e) {
      // Keep the draft as-is so nothing typed is lost.
      notify(`税金を保存できませんでした：${e instanceof Error ? e.message : '不明なエラー'}（入力内容は保持されています）`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <header className="top">
        <div><h1>税金</h1>
          <div className="sub">支払い月は固定です。年度ごと・支払い回ごとに金額を入力してください。見込みで入れておき、通知が来たら上書きできます。空欄の回は未入力として計上されません。</div>
        </div>
        <button className="btn" disabled={!loaded || saving} onClick={() => void save()}>
          {saving ? '保存中…' : '保存する'}
        </button>
      </header>
      <section className="card">
        <p className="sub">支払いはカード払いとして、支払い月のカード定期分に積み上がり、翌月に引き落とされます。銀行口座からの出金としては別に計上しません。カードが未選択の税金は積み上げ対象外です。</p>
      </section>
      {TAX_KINDS.map((def) => (
        <section className="card" key={def.kind}>
          <h2>{def.name}</h2>
          <div className="field"><label>支払いカード</label>
            <select value={cardByKind[def.kind] ?? ''}
              onChange={(e) => setCardByKind((prev) => ({ ...prev, [def.kind]: e.target.value }))}>
              <option value="">未選択（積み上げ対象外）</option>
              {cards.map((card) => <option key={card.id} value={card.id}>{card.name}</option>)}
            </select>
          </div>
          <div className="table-wrap">
            <table>
              <thead><tr><th>年度</th>
                {def.months.map((m, i) => (
                  <th key={i}>第{i + 1}回（{m.yearOffset ? '翌年' : ''}{m.month}月）</th>
                ))}
                <th>年間合計</th></tr></thead>
              <tbody>
                {years.map((fy) => {
                  const total = def.months.reduce((sum, _m, i) => {
                    const amount = parseYen((draft[key(def.kind, fy, i + 1)] ?? '').trim());
                    return sum + (Number.isInteger(amount) && amount > 0 ? amount : 0);
                  }, 0);
                  return (
                    <tr key={fy}><td>{fy}年度</td>
                      {def.months.map((_m, i) => (
                        <td key={i}>
                          <input inputMode="numeric" placeholder="未入力"
                            aria-label={`${def.name} ${fy}年度 第${i + 1}回（${taxPaymentDate(def.kind, fy, i + 1)?.slice(0, 7)}支払い）`}
                            value={draft[key(def.kind, fy, i + 1)] ?? ''}
                            onChange={(e) => setDraft((prev) => ({ ...prev, [key(def.kind, fy, i + 1)]: e.target.value }))}
                            style={{ width: 120, padding: '8px 10px', border: '1px solid #ddd4c6', borderRadius: 10 }} />
                        </td>
                      ))}
                      <td><b className="amt">{total > 0 ? yen(total) : '—'}</b></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      <button className="btn wide" disabled={!loaded || saving} onClick={() => void save()}>
        {saving ? '保存中…' : '保存する'}
      </button>
    </>
  );
}
