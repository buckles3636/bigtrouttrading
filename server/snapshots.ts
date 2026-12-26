// Rewrites the recorded valuations an admin correction affects, as if the ledger had been right all along.
import type pg from 'pg';
import { config } from './config.ts';
import { transaction } from './db.ts';
import { calculate, type Entry, type Event, type Quote } from './ledger.ts';

const PAGE = 2000;
// Microseconds: an entry and the valuation right after it can share a millisecond.
const MICROS = (column: string) => `(extract(epoch FROM ${column})*1000000)::bigint::text`;

type Row = {
  id: string;
  from: string;
  removed: string | null;
  data: Entry;
  published: Date;
};
type QuoteRow = {
  id: string;
  instrument: string;
  price: string;
  as_of: Date;
  source: string;
  quality: Quote['quality'];
  received: string;
};
const QUOTE_COLUMNS = `id,instrument_id AS instrument,price::text,as_of,source,quality,${MICROS('received_at')} AS received`;

/** Recomputes one player's valuations from `since` on. Resolves to the number that changed. */
export async function rebuildSnapshots(db: pg.Pool, userId: string, since: string) {
  // Valuations are written with their entry under the ledger lock, so these two match. Later ones are already right.
  const { entries, end } = await transaction(
    async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(20260929)');
      const recorded = await client.query<{ end: string }>(
        'SELECT COALESCE(max(id),0)::text AS end FROM snapshots WHERE user_id=$1',
        [userId],
      );
      const { rows } = await client.query<Row>(
        `SELECT id,${MICROS('published_at')} AS from,${MICROS('voided_at')} AS removed,data,published_at AS published
         FROM events WHERE user_id=$1 AND voided_by IS NULL ORDER BY published_at,id`,
        [userId],
      );
      return { entries: rows, end: recorded.rows[0].end };
    },
    { pool: db },
  );
  // Until its player removed it, an entry counted. One the admin removed never should have.
  const ledgerAt = (at: number): Event[] =>
    entries
      .filter((e) => Number(e.from) <= at && (e.removed === null || Number(e.removed) > at))
      .map((e) => ({ id: e.id, userId, publishedAt: e.published.toISOString(), data: e.data }));
  const changes = entries
    .flatMap((e) => [Number(e.from), ...(e.removed === null ? [] : [Number(e.removed)])])
    .sort((a, b) => a - b);

  const instruments = [
    ...new Set(entries.flatMap((e) => (e.data.type === 'trade' ? [e.data.instrument.id] : []))),
  ];
  const latest: Record<string, Quote> = {},
    newest = new Map<string, [number, number]>();
  /** The latest price by its own time wins, exactly as when it was live. */
  const learn = (q: QuoteRow) => {
    const rank: [number, number] = [q.as_of.getTime(), Number(q.id)],
      known = newest.get(q.instrument);
    if (known && (known[0] > rank[0] || (known[0] === rank[0] && known[1] > rank[1]))) return;
    newest.set(q.instrument, rank);
    latest[q.instrument] = {
      price: q.price,
      asOf: q.as_of.toISOString(),
      source: q.source,
      quality: q.quality,
    };
  };
  const before = await db.query<QuoteRow>(
    `SELECT q.* FROM unnest($1::text[]) i CROSS JOIN LATERAL (
      SELECT ${QUOTE_COLUMNS} FROM quotes WHERE instrument_id=i AND received_at<=$2 ORDER BY as_of DESC,id DESC LIMIT 1) q`,
    [instruments, since],
  );
  before.rows.forEach(learn);

  let changed = 0,
    cursor: { at: string; id: string } = { at: since, id: '0' },
    ledger: Event[] = [],
    validUntil = -Infinity;
  for (;;) {
    const page = (
      await db.query<{ id: string; at: string; micros: string }>(
        `SELECT id,at::text,${MICROS('at')} AS micros FROM snapshots WHERE user_id=$1 AND (at,id)>($2::timestamptz,$3::bigint) AND id<=$4 ORDER BY at,id LIMIT ${PAGE}`,
        [userId, cursor.at, cursor.id, end],
      )
    ).rows;
    if (!page.length) return changed;
    const last = page.at(-1)!;
    const quotes = (
      await db.query<QuoteRow>(
        `SELECT ${QUOTE_COLUMNS} FROM quotes WHERE instrument_id=ANY($1) AND received_at>$2::timestamptz AND received_at<=$3::timestamptz ORDER BY received_at,id`,
        [instruments, cursor.at, last.at],
      )
    ).rows;
    let next = 0;
    const ids: string[] = [],
      equity: (string | null)[] = [],
      profit: (string | null)[] = [],
      stale: boolean[] = [];
    for (const row of page) {
      const at = Number(row.micros);
      while (next < quotes.length && Number(quotes[next].received) <= at) learn(quotes[next++]);
      if (at >= validUntil) {
        ledger = ledgerAt(at);
        validUntil = changes.find((change) => change > at) ?? Infinity;
      }
      let value: ReturnType<typeof calculate>;
      try {
        value = calculate(ledger, config.terms, latest, Math.floor(at / 1000));
      } catch {
        // Only possible while an entry its player later removed still counted, which charts leave out.
        continue;
      }
      ids.push(row.id);
      equity.push(value.equity);
      profit.push(value.profit);
      stale.push(value.holdings.some((h) => h.stale));
    }
    const updated = await db.query(
      `UPDATE snapshots s SET equity=n.equity,profit=n.profit,stale=n.stale
       FROM unnest($1::bigint[],$2::numeric[],$3::numeric[],$4::boolean[]) AS n(id,equity,profit,stale)
       WHERE s.id=n.id AND (s.equity,s.profit,s.stale) IS DISTINCT FROM (n.equity,n.profit,n.stale)`,
      [ids, equity, profit, stale],
    );
    changed += updated.rowCount ?? 0;
    cursor = last;
  }
}

/** Works through the corrections the web server has queued. */
export async function rebuildQueued(db: pg.Pool) {
  const queued = (
    await db.query<{ user_id: string; since: string; ids: string[] }>(
      'SELECT user_id,min(since)::text AS since,array_agg(id) AS ids FROM snapshot_rebuilds GROUP BY user_id',
    )
  ).rows;
  for (const { user_id, since, ids } of queued) {
    await rebuildSnapshots(db, user_id, since);
    // A correction made meanwhile has its own row and is handled next.
    await db.query('DELETE FROM snapshot_rebuilds WHERE id=ANY($1::bigint[])', [ids]);
  }
}
