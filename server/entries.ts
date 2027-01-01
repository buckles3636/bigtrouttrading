// What every ledger write shares, whether a player or the admin makes it.
import Decimal from 'decimal.js';
import type pg from 'pg';
import { futuresProduct } from './coinbase-futures.ts';
import { config } from './config.ts';
import { HttpError } from './http-error.ts';
import { validateKalshiLegs } from './kalshi.ts';
import { instrumentKey, type calculate, type Entry, type Event } from './ledger.ts';

export type Trade = Extract<Entry, { type: 'trade' }>;

/** Serialises ledger writes with each other and with the worker's rebuys, then locks the player. */
export async function lockLedger(client: pg.PoolClient, userId: string) {
  await client.query('SELECT pg_advisory_xact_lock(20260929)');
  await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [userId]);
}

/** Refuses a time outside the competition or in the future. */
export function checkTime(value: string) {
  const { start, end } = config.schedule;
  const at = Date.parse(value);
  if (at < Date.parse(start) || at >= Date.parse(end))
    throw new HttpError(400, 'Execution time must fall within the competition period');
  if (at > Date.now() + 60000) throw new HttpError(400, 'Execution time cannot be in the future');
}

/** Checks that need no database: competition window, price bounds, Kalshi legs, and futures contract details. */
export async function checkTrade(
  trade: Trade,
  {
    knownInstrument = false,
    kalshiRequest = fetch,
  }: { knownInstrument?: boolean; kalshiRequest?: typeof fetch } = {},
) {
  checkTime(trade.executedAt);
  if (trade.instrument.kind === 'prediction' && Number(trade.price) > 1)
    throw new HttpError(
      400,
      'Prediction contracts cost at most $1. Enter the price in dollars, e.g. 0.54 for 54¢.',
    );
  if (trade.instrument.provider === 'kalshi' && trade.instrument.legs?.length) {
    const qty = new Decimal(trade.quantity);
    if (
      trade.instrument.legs.length === 1 &&
      qty.gt(0) &&
      (!trade.instrument.stakeBack || !new Decimal(trade.instrument.stakeBack).eq(trade.price))
    )
      throw new HttpError(400, 'Whole-number line stakeBack must match the entry price');
    if (!knownInstrument) {
      if (qty.lt(0)) throw new HttpError(400, 'Leg-based positions can only be opened by buying');
      try {
        await validateKalshiLegs(trade.instrument.legs, kalshiRequest);
      } catch (error) {
        throw new HttpError(400, (error as Error).message);
      }
    }
  }
  // An expired contract is no longer listed, but its details were checked when it was first used.
  if (trade.instrument.kind !== 'perp' || knownInstrument) return;
  try {
    const product = await futuresProduct(trade.instrument.providerId);
    if (!new Decimal(product.multiplier).eq(trade.instrument.multiplier))
      throw new Error('Contract size does not match Coinbase');
    if (!new Decimal(trade.quantity).isInteger())
      throw new Error('Use whole Coinbase futures contracts');
  } catch (error) {
    throw new HttpError(400, (error as Error).message);
  }
}

/** One instrument ID means one contract for everybody: they share its prices. */
export function checkInstrument(all: Event[], data: Entry) {
  if (data.type !== 'trade') return;
  const conflicts = all.some(
    (e) =>
      e.data.type === 'trade' &&
      // Wrong details the admin has corrected must not block the right ones.
      !e.voidedByAdmin &&
      e.data.instrument.id === data.instrument.id &&
      instrumentKey(e.data.instrument) !== instrumentKey(data.instrument),
  );
  if (conflicts) throw new HttpError(400, 'Instrument ID already has different contract details');
}

/** True when a retried request carries the same content, comparing as PostgreSQL stored it. */
export async function sameJson(
  client: Pick<pg.PoolClient, 'query'>,
  stored: unknown,
  sent: unknown,
) {
  const result = await client.query('SELECT $1::jsonb=$2::jsonb AS same', [
    JSON.stringify(stored),
    JSON.stringify(sent),
  ]);
  return result.rows[0].same as boolean;
}

export async function insertSnapshot(
  client: pg.PoolClient,
  userId: string,
  portfolio: ReturnType<typeof calculate>,
) {
  await client.query(
    'INSERT INTO snapshots(user_id,at,equity,profit,stale) VALUES($1,clock_timestamp(),$2,$3,$4)',
    [userId, portfolio.equity, portfolio.profit, portfolio.holdings.some((h) => h.stale)],
  );
}
