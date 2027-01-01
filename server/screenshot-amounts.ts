import Decimal from 'decimal.js';
import { americanOddsPayout } from '../shared/trade-entry.ts';
import type { ExtractedTrade } from './screenshot-ai.ts';

const ENTRY_LABEL = /avg|average|cost|fill|execut|entry|paid|bought|purchase|\bper\b|each|@/i;
const LIMIT_LABEL = /limit|stop|trigger/i;
const CURRENT_LABEL = /current|last|mark|now|today|\bbid\b|\bask\b|live/i;

const decimals = (n: number) => (String(n).split('.')[1] ?? '').length;
const positive = (n: number | null) => (n !== null && n > 0 ? n : null);
const text = (n: number | null) => (n === null ? '' : new Decimal(n).toFixed());

/**
 * Quantity and price per unit, checked against the total on the screenshot.
 * Only a price that was paid counts: a fill or average beats a limit price, and a current price
 * never becomes an entry price. A limit price counts only for an order that was `filled`.
 * An empty string means "not shown".
 */
export function readUnits(
  t: ExtractedTrade,
  { multiplier = 1, isContract = false, filled = false } = {},
): { quantity: string; price: string; warning: string | null } {
  // Contracts cost at most $1, so anything above is cents.
  const unit = (n: number | null) =>
    n === null || n < 0 ? null : isContract && n > 1 ? new Decimal(n).div(100).toNumber() : n;
  const payout = isContract && t.action !== 'sell' ? positive(t.payout) : null;
  const total = positive(t.stake);
  const fee = positive(t.fee) ?? 0;

  const label = t.priceLabel ?? '';
  const isLimit = LIMIT_LABEL.test(label);
  let price = unit(t.price);
  const limit = unit(t.limitPrice) ?? (isLimit ? price : null);
  // A price without a telling label is a trade price only next to the time of the trade.
  if (isLimit || (!ENTRY_LABEL.test(label) && (!t.time || CURRENT_LABEL.test(label)))) price = null;

  // Each contract pays $1, so the payout is their number; else the total without the fee tells it,
  // but only as a whole number: anything else hides a fee or a rounded price.
  let quantity = positive(t.quantity) ?? payout;
  if (!quantity && isContract && price && total && t.time) {
    const count = (total - fee) / price;
    if (count > 0.5 && Math.abs(count - Math.round(count)) < 0.02) quantity = Math.round(count);
  }

  let warning: string | null = null;
  if (quantity && payout && Math.abs(quantity - payout) > 0.011)
    warning = `${quantity} contracts do not match the payout of $${payout.toFixed(2)}.`;
  if (quantity && total) {
    const fits = (p: number) => {
      const cost = quantity * p * multiplier;
      const rounding =
        0.5 * 10 ** -Math.max(2, decimals(p)) * quantity * multiplier +
        (Number.isInteger(quantity)
          ? 0
          : 0.5 * 10 ** -Math.max(4, decimals(quantity)) * p * multiplier);
      return [cost, cost + fee, cost - fee].some((c) => Math.abs(c - total) <= rounding + 0.011);
    };
    if (filled && (price === null || !fits(price)) && limit !== null && fits(limit)) price = limit;
    else if (price !== null && !fits(price))
      warning = `${quantity} at $${price} does not match the total of $${total.toFixed(2)}. Check quantity and price.`;
  }

  // Work out one missing number from the total, unless the total may be today's value or include a fee.
  const canDerive = total !== null && !!t.time && fee === 0 && multiplier === 1;
  return {
    quantity:
      canDerive && !quantity && price && !isContract
        ? new Decimal(total).div(price).toDecimalPlaces(8, Decimal.ROUND_DOWN).toFixed()
        : text(quantity),
    price:
      canDerive && quantity && price === null && limit === null && t.currentPrice === null
        ? new Decimal(total)
            .div(quantity)
            .toDecimalPlaces(isContract ? 12 : 4)
            .toFixed()
        : text(price),
    warning,
  };
}

/** Whether a payout agrees with the stake at these American odds, allowing for their rounding. */
export function payoutFitsOdds(stake: number, odds: number, payout: number): boolean {
  try {
    const expected = americanOddsPayout(stake, odds);
    const oneOff = americanOddsPayout(stake, odds + Math.sign(odds));
    const slack = Decimal.max(0.05, expected.minus(oneOff).abs().plus(0.02));
    return expected.minus(payout).abs().lte(slack);
  } catch {
    return false;
  }
}
