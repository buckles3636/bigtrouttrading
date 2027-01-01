import type { Pool } from 'pg';
import { z } from 'zod';
import { betLabel, contractSideName } from './bet-names.ts';
import type { PublicCorrection } from './public-corrections.ts';
import type { TradeValue, Settlement, Position } from './ledger.ts';

import type { KalshiLeg } from '../shared/instruments.ts';

type PublicLeg = KalshiLeg & { follows: string; tieFollows?: string };

function publicLegs(i: any): { legs?: PublicLeg[]; stakeBack?: string } {
  if (!i.legs?.length) return {};
  return {
    legs: i.legs.map((l: any) => ({
      ticker: l.ticker,
      outcome: l.outcome,
      ...(l.bet ? { bet: l.bet } : {}),
      follows: l.follows ?? contractSideName(l.ticker, l.outcome),
      ...(l.tie
        ? {
            tie: { ticker: l.tie.ticker, outcome: l.tie.outcome },
            tieFollows: l.tieFollows ?? contractSideName(l.tie.ticker, l.tie.outcome),
          }
        : {}),
    })),
    ...(i.stakeBack ? { stakeBack: i.stakeBack } : {}),
  };
}

// Explicit public projection: no notes, cash events or account metadata.
export function publicTrade(row: any) {
  const d = row.data,
    i = d.instrument;
  return {
    id: row.id,
    publishedAt: new Date(row.published_at).toISOString(),
    voidedAt: row.voided_at ? new Date(row.voided_at).toISOString() : null,
    instrument: {
      label: betLabel(i),
      kind: i.kind,
      outcome: i.outcome,
      multiplier: i.multiplier,
      expiry: i.expiry,
      strike: i.strike,
      optionType: i.optionType,
      ...publicLegs(i),
    },
    quantity: d.quantity,
    price: d.price,
    fee: d.fee,
    platform: d.platform,
    ...(d.bet ? { bet: d.bet } : {}),
    executedAt: d.executedAt,
    leverage: d.leverage,
    margin: d.margin,
  };
}
/** The original keeps the same public fields as any other trade. */
function publicCorrection(c: PublicCorrection | undefined) {
  if (c?.original?.type !== 'trade') return c && { kind: c.kind, reason: c.reason, at: c.at };
  const { instrument, quantity, price, fee, platform, executedAt } = c.original;
  return {
    kind: c.kind,
    reason: c.reason,
    at: c.at,
    original: {
      instrument: {
        label: betLabel(instrument),
        kind: instrument.kind,
        outcome: instrument.outcome,
      },
      quantity,
      price,
      fee,
      platform,
      executedAt,
    },
  };
}
export async function publicProfile(
  db: Pool,
  params: unknown,
  query: unknown,
  book?: (
    id: string,
  ) =>
    | { values: Record<string, TradeValue>; settlements: Settlement[]; positions: Position[] }
    | undefined,
  removed?: (id: string) => any[],
  correction?: (entryId: string) => PublicCorrection | undefined,
) {
  const { id } = z.object({ id: z.string().uuid() }).parse(params);
  const { before } = z.object({ before: z.string().uuid().optional() }).parse(query);
  const person = await db.query('SELECT id,name FROM users WHERE id=$1', [id]);
  if (!person.rowCount) return null;
  if (before) {
    const cursor = await db.query(
      "SELECT id FROM events WHERE id=$1 AND user_id=$2 AND data->>'type'='trade'",
      [before, id],
    );
    if (!cursor.rowCount)
      throw Object.assign(new Error('Invalid trade cursor'), { statusCode: 400 });
  }
  const result = await db.query(
    `SELECT id,data,published_at,voided_at FROM events
  WHERE user_id=$1 AND data->>'type'='trade' AND NOT EXISTS(SELECT 1 FROM events r WHERE r.replaces=events.id)
  ${before ? 'AND (published_at,id)<(SELECT published_at,id FROM events WHERE id=$2 AND user_id=$1)' : ''}
  ORDER BY published_at DESC,id DESC LIMIT 51`,
    before ? [id, before] : [id],
  );
  const rows = result.rows.slice(0, 50),
    nextCursor = result.rows.length > 50 ? rows.at(-1).id : null;
  const b = book?.(id);
  // Settlement rows belong to the page whose publication-time window contains their settlement time.
  const upper = before
    ? Date.parse(
        (await db.query('SELECT published_at FROM events WHERE id=$1', [before])).rows[0]
          .published_at,
      )
    : Infinity;
  const lower = nextCursor ? Date.parse(rows.at(-1).published_at) : -Infinity;
  const settlements = (b?.settlements ?? [])
    .filter((x) => {
      const t = Date.parse(x.at);
      return t < upper && t >= lower;
    })
    .map(publicSettlement);
  // First page also carries the one-entry-per-position view and removed (corrected) entries.
  const extra = before
    ? {}
    : {
        positions: (b?.positions ?? []).map((p) => ({
          ...publicPosition(p),
          corrections: p.tradeIds.flatMap((t) => publicCorrection(correction?.(t)) ?? []),
        })),
        removed: (removed?.(id) ?? []).map((r) => ({
          ...publicTrade(r),
          correction: publicCorrection(correction?.(r.id)),
        })),
      };
  return {
    person: person.rows[0],
    trades: rows.map((r) => ({
      ...publicTrade(r),
      value: b?.values[r.id] ?? null,
      correction: publicCorrection(correction?.(r.id)),
    })),
    settlements,
    nextCursor,
    ...extra,
  };
}
function publicSettlement(x: Settlement) {
  const i = x.instrument;
  return {
    id: x.id,
    at: x.at,
    instrument: {
      label: i.label,
      kind: i.kind,
      outcome: i.outcome,
      multiplier: i.multiplier,
      ...publicLegs(i),
    },
    quantity: x.quantity,
    price: x.price,
    proceeds: x.proceeds,
    basis: x.basis,
    realized: x.realized,
  };
}
function publicPosition(x: Position) {
  const i = x.instrument;
  return {
    id: x.id,
    instrument: {
      label: i.label,
      kind: i.kind,
      outcome: i.outcome,
      multiplier: i.multiplier,
      expiry: i.expiry,
      strike: i.strike,
      optionType: i.optionType,
      ...publicLegs(i),
    },
    side: x.side,
    status: x.status,
    openedAt: x.openedAt,
    closedAt: x.closedAt,
    opened: x.opened,
    openTotal: x.openTotal,
    closed: x.closed,
    closeTotal: x.closeTotal,
    quantity: x.quantity,
    currentValue: x.currentValue,
    fees: x.fees,
    realized: x.realized,
    unrealized: x.unrealized,
    opens: x.opens,
    closes: x.closes,
    platforms: x.platforms,
    ...(x.bets?.length ? { bets: x.bets } : {}),
  };
}
