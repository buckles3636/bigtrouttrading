import Decimal from 'decimal.js';
import { config } from './config.ts';
import { calculate, type Entry, type Event, type Quote } from './ledger.ts';
// Enforce new/increased futures exposure without reinterpreting historical entries.
export function checkLeverageLimit(
  events: Event[],
  entry: Entry,
  quotes: Record<string, Quote>,
  now = Date.now(),
) {
  if (entry.type !== 'trade' || entry.instrument.kind !== 'perp') return;
  const before = calculate(events, config.terms, quotes, now);
  const held = before.holdings.find((h) => h.instrument.id === entry.instrument.id);
  const old = new Decimal(held?.quantity || 0),
    change = new Decimal(entry.quantity),
    next = old.plus(change);
  const opens =
    old.isZero() || old.isPositive() === change.isPositive() || change.abs().gt(old.abs());
  if (!opens || next.isZero()) return; // Always allow reductions and closes, including stale positions.
  if (before.prizeValue === null || before.holdings.some((h) => h.stale))
    throw new Error(
      'A fresh price for every existing position is required to check the leverage limit. Wait for prices or request a reviewed valuation.',
    );
  const after = calculate(
    [
      ...events,
      {
        id: 'leverage-check',
        userId: 'check',
        publishedAt: new Date(now).toISOString(),
        data: entry,
      },
    ],
    config.terms,
    quotes,
    now,
  );
  const position = after.holdings.find((h) => h.instrument.id === entry.instrument.id)!;
  const required = new Decimal(position.margin!);
  if (!required.lt(before.prizeValue))
    throw new Error(
      `Leverage rule: this position requires $${required.toFixed(2)} margin (notional ÷ effective leverage), which must be strictly less than your $${new Decimal(before.prizeValue).toFixed(2)} total competition portfolio value. Reduce the position size or use the actual higher leverage of your trade.`,
    );
}
