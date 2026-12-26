import { db } from './db.ts';
import { parallelLimit } from './pricing.ts';

// One point per equal slice of time: its close, so ordinary movement inside a slice never draws a spike.
// The rows on either side of a missing valuation or a change in money put in are kept too, so gaps and rebuys
// sit at their real time and width. A slice that flickers is treated as missing as a whole, which bounds the result.
// Points an entry later removed by its player was part of are left out. After an admin correction the worker
// recomputes them instead.
// A slice is stale only when every valuation in it used last-available prices, so overnight closes don't dash whole days.
export const historyQuery = (buckets: number, where = '') => `WITH eligible AS (
 SELECT s.*,round(s.equity-s.profit,6) AS contributed FROM snapshots s WHERE ${where} NOT EXISTS(
  SELECT 1 FROM events e WHERE e.user_id=s.user_id AND e.voided_at IS NOT NULL AND e.voided_by IS NULL AND s.at>=e.published_at AND s.at<e.voided_at)
), placed AS (
 SELECT *,LEAST(${buckets - 1},floor(${buckets}*extract(epoch FROM at-min(at) OVER everything)/NULLIF(extract(epoch FROM max(at) OVER everything-min(at) OVER everything),0))) AS bucket,
 lag(equity IS NULL) OVER ordered AS missing_before,lead(equity IS NULL) OVER ordered AS missing_after,
 lag(contributed) OVER ordered<>contributed AS paid_in,lead(contributed) OVER ordered<>contributed AS pays_in
 FROM eligible WINDOW everything AS (PARTITION BY user_id),ordered AS (PARTITION BY user_id ORDER BY at,id)
), ranked AS (
 SELECT *,bool_and(stale) OVER slice AS bucket_stale,max(equity) OVER slice AS high,min(equity) OVER slice AS low,
 count(*) FILTER(WHERE equity IS NULL AND missing_before IS NOT TRUE) OVER slice AS gaps,
 row_number() OVER(PARTITION BY user_id,bucket ORDER BY at DESC,id DESC) AS last
 FROM placed WINDOW slice AS (PARTITION BY user_id,bucket)
) SELECT user_id,at,(CASE WHEN gaps>3 THEN NULL ELSE equity END)::text AS equity,profit::text,bucket_stale AS stale,high,low FROM ranked
 WHERE last=1 OR gaps<=3 AND (equity IS NULL AND missing_before IS NOT TRUE OR equity IS NOT NULL AND (missing_before OR missing_after OR paid_in OR pays_in))
 ORDER BY user_id,at,id`;

// New snapshots arrive about once a minute and the board adds the live value itself, so each player's points are
// kept for a while. A due refresh runs behind the request; only a player whose ledger changed is waited for.
const FRESH = 60000,
  USABLE = 5 * 60000,
  READERS = 3;
type Point = { at: Date; equity: string | null; profit: string | null; stale: boolean };
type Chart = { version: string; readAt: number; points: Point[] };
const pointsSQL = historyQuery(120, 's.user_id=$1 AND');
// Changes with every entry and removal, and when the worker is done redrawing after an admin correction.
const versionsSQL = `SELECT e.user_id AS id,count(*)||':'||count(e.voided_at)||':'||COALESCE(
 (SELECT string_agg(r.id::text,',' ORDER BY r.id) FROM snapshot_rebuilds r WHERE r.user_id=e.user_id),'') AS version
 FROM events e GROUP BY e.user_id`;

export function chartHistory(client: Pick<typeof db, 'query'> = db) {
  const charts = new Map<string, Chart>();
  let refreshing: Promise<void> | undefined;
  type Version = { id: string; version: string };
  const read = (players: Version[]) =>
    parallelLimit(players, READERS, async ({ id, version }) => {
      const readAt = Date.now();
      const { rows } = await client.query(pointsSQL, [id]);
      const points = rows.map(({ at, equity, profit, stale }) => ({ at, equity, profit, stale }));
      charts.set(id, { version, readAt, points });
    });
  return async () => {
    // Read before the points: a change in between is then noticed the next time.
    const versions = (await client.query<Version>(versionsSQL)).rows;
    const olderThan = (age: number) => (player: Version) => {
      const chart = charts.get(player.id);
      return !chart || chart.version !== player.version || Date.now() - chart.readAt > age;
    };
    await read(versions.filter(olderThan(USABLE)));
    const due = versions.filter(olderThan(FRESH));
    // A failure shows once the points are too old to use.
    if (due.length && !refreshing)
      refreshing = read(due)
        .catch(() => {})
        .finally(() => (refreshing = undefined));
    return new Map(versions.map(({ id }) => [id, charts.get(id)!.points]));
  };
}
