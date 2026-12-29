import { db, events, quotes, settlementTimes } from './db.ts';
import { calculate, isPlayer, tradeBook, positionBook, type Event } from './ledger.ts';
import { coalescedCache } from './cache.ts';
import { chartHistory, historyQuery } from './chart-history.ts';
import { loadBetNames, withBetNames } from './bet-names.ts';
import { config } from './config.ts';
import { publicCorrections } from './public-corrections.ts';
import { publicChances, refreshContracts, resultsClose } from './win-chances.ts';

export function groupEvents(all: Event[]) {
  const grouped = new Map<string, Event[]>();
  for (const e of all) {
    let list = grouped.get(e.userId);
    if (!list) {
      list = [];
      grouped.set(e.userId, list);
    }
    list.push(e);
  }
  return grouped;
}

// The board values everyone from the latest prices, which can be newer than the last snapshot.
// Ending the line on that same valuation keeps a chart and the numbers beside it in agreement.
type Point = { at: string | Date; equity: string | null; profit: string | null; stale: boolean };
export function withCurrent<T extends Point>(
  history: T[],
  now: { equity: string | null; profit: string | null; holdings: { stale: boolean }[] },
  at: string,
): (T | Point)[] {
  const last = history.at(-1),
    same = (a: string | null, b: string | null) =>
      a === b || (a !== null && b !== null && Number(a) === Number(b));
  if (last && same(last.equity, now.equity) && same(last.profit, now.profit)) return history;
  return [
    ...history,
    { at, equity: now.equity, profit: now.profit, stale: now.holdings.some((h) => h.stale) },
  ];
}

const readCharts = chartHistory();
export const boardCache = coalescedCache(5000, async () => {
  const [recorded, marks, people, charts, settledAt] = await Promise.all([
    events(),
    quotes(),
    db.query('SELECT id,name FROM users ORDER BY created_at,id'),
    readCharts(),
    settlementTimes(),
  ]);
  void loadBetNames(recorded);
  const all = withBetNames(recorded);
  const grouped = groupEvents(all),
    players = people.rows.filter((u) => isPlayer(grouped.get(u.id)));
  const serverTime = new Date().toISOString();
  const portfolios = players.map((u) => {
    const now = calculate(grouped.get(u.id) || [], config.terms, marks);
    return { ...u, ...now, history: withCurrent(charts.get(u.id) || [], now, serverTime) };
  });
  const now = Date.now();
  if (now >= Date.parse(config.schedule.end) && now < resultsClose())
    void refreshContracts(portfolios);
  const chances = publicChances(portfolios);
  const books = new Map(
    players.map((u) => [
      u.id as string,
      {
        ...tradeBook(grouped.get(u.id) || [], marks, settledAt),
        positions: positionBook(grouped.get(u.id) || [], marks, settledAt),
      },
    ]),
  );
  return { all, recorded, portfolios, chances, books, ...publicCorrections(all), serverTime };
});

// Detailed single-player history for a selectable window: finer slices, plus the last point before the window so the
// line starts at the left edge. The window ends at the latest valuation, so charts stay full after the competition closes.
export const historyRanges = {
  '1d': 86400000,
  '7d': 7 * 86400000,
  '30d': 30 * 86400000,
  all: 0,
} as const;
export async function playerHistory(userId: string, range: keyof typeof historyRanges) {
  const [board, latest] = await Promise.all([
    boardCache.get(),
    db.query('SELECT max(at) AS at FROM snapshots WHERE user_id=$1', [userId]),
  ]);
  const person = board.portfolios.find((p) => p.id === userId),
    newest = latest.rows[0].at as Date | null;
  const since =
    historyRanges[range] && newest
      ? new Date(newest.getTime() - historyRanges[range])
      : new Date(0);
  const sql = `WITH h AS (${historyQuery(360, 's.user_id=$1 AND s.at>=$2 AND')})
  SELECT at,equity,profit,stale,high,low FROM h
  UNION ALL (SELECT s.at,s.equity::text,s.profit::text,s.stale,NULL,NULL FROM snapshots s WHERE s.user_id=$1 AND s.at<$2 AND NOT EXISTS(
   SELECT 1 FROM events e WHERE e.user_id=s.user_id AND e.voided_at IS NOT NULL AND e.voided_by IS NULL AND s.at>=e.published_at AND s.at<e.voided_at) ORDER BY s.at DESC,s.id DESC LIMIT 1)
  ORDER BY at`;
  const rows = (await db.query(sql, [userId, since])).rows;
  const recorded = rows.map((x) => ({
    at: new Date(x.at).toISOString(),
    equity: x.equity as string | null,
    profit: x.profit as string | null,
    stale: x.stale as boolean,
  }));
  const history = person ? withCurrent(recorded, person, board.serverTime) : recorded;
  // Closes hide the extremes inside a slice, so report those separately.
  const values = [
    ...rows.flatMap((x) => [x.high, x.low]),
    ...(history !== recorded ? [history.at(-1)!.equity] : []),
  ]
    .filter((x) => x !== null)
    .map(Number);
  return {
    history,
    since: historyRanges[range] ? since.toISOString() : null,
    high: values.length ? Math.max(...values) : null,
    low: values.length ? Math.min(...values) : null,
  };
}
