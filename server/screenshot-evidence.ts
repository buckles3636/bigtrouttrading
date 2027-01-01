// What the printed words prove about a trade. The reader's own conclusion is only compared with them.
import type { ExtractedLeg, ExtractedTrade } from './screenshot-ai.ts';

const CANCELLED = /cancel|reject|expired|declined|failed|refund|\bvoid/i;
const NOT_FILLED =
  /\bunfilled\b|\bnot (?:yet )?filled\b|pending|resting|working|queued|\bopen orders?\b/i;
const FILLED = /\b(?:filled|executed|completed?|bought|sold|purchased|positions?|holdings?)\b/i;
const FILL_PRICE = /avg|average|cost|fill|execut|entry|paid|bought|purchase/i;
// "8 of 20 filled" or "8/20"; the second number tells it from a date.
const FILL_COUNT = /(?<![\d/.])(\d[\d,]*(?:\.\d+)?)\s*(of|\/)\s*(\d[\d,]*(?:\.\d+)?)(?![\d/])/i;

const sidesIn = (text: string | null) =>
  new Set(
    // "No. 12 Alabama" is a rank.
    [...(text ?? '').matchAll(/\b(yes|no)\b(?!\.\s*\d)/gi)].map(
      (m) => m[1].toLowerCase() as 'yes' | 'no',
    ),
  );

/** The side of an event contract; certain only when the printed words name that side and no other. */
export function readSide(leg: ExtractedLeg): { side: 'yes' | 'no' | null; certain: boolean } {
  const wording = sidesIn(leg.exactWording);
  const words = sidesIn(leg.sideWords);
  const printed = words.size ? words : wording;
  const side = printed.size === 1 ? [...printed][0] : leg.side;
  const certain =
    printed.size === 1 && (leg.side ?? side) === side && [...wording].every((s) => s === side);
  return { side, certain };
}

const toNumber = (s: string) => Number(s.replaceAll(',', ''));

/** Whether an order was filled, and how much of it. `warning` says why it cannot be ticked. */
export function readOrder(t: ExtractedTrade): {
  filled: boolean;
  quantity: number | null;
  warning: string | null;
} {
  const words = t.statusWords ?? '';
  const [, done, separator, ordered] = FILL_COUNT.exec(words) ?? [];
  const isCount = separator && (separator !== '/' || toNumber(ordered) === t.quantity);
  const filledQuantity = t.filledQuantity ?? (isCount ? toNumber(done) : null);
  const label = t.priceLabel ?? '';
  const filled =
    filledQuantity !== null
      ? filledQuantity > 0
      : !NOT_FILLED.test(words) &&
        (FILLED.test(words) || (FILL_PRICE.test(label) && !/limit|stop|\best/i.test(label)));
  const quantity = filledQuantity || t.quantity;

  const warning = isCancelled(t)
    ? 'This order was cancelled, rejected or expired.'
    : !filled && (t.status === 'pending' || filledQuantity === 0 || NOT_FILLED.test(words))
      ? 'This order is not filled yet. Add it once it is.'
      : /partial/i.test(words) || (filledQuantity && t.quantity && filledQuantity !== t.quantity)
        ? 'Only part of this order is filled. Check the quantity.'
        : t.status === 'pending'
          ? 'This order is not filled yet. Add it once it is.'
          : !filled && [t.price, t.limitPrice, t.stake].some((n) => n !== null)
            ? 'The screenshot does not show that this order was filled.'
            : t.action === null ||
                (/\bsold\b/i.test(words) && t.action === 'buy') ||
                (/\b(?:bought|purchased)\b/i.test(words) && t.action === 'sell')
              ? 'Check whether this is a buy or a sell.'
              : null;
  return { filled, quantity, warning };
}

export const isCancelled = (t: ExtractedTrade) =>
  t.status === 'cancelled' || CANCELLED.test(t.statusWords ?? '');

export const isCashedOut = (t: ExtractedTrade) =>
  t.status === 'cashed_out' || /\bcashed out\b/i.test(t.statusWords ?? '');

/** Won or lost, by the reader's answer or by the printed words. */
export const isDecided = (t: ExtractedTrade) =>
  t.status === 'won' ||
  t.status === 'lost' ||
  /\b(?:won|lost|settled)\b/i.test(t.statusWords ?? '');
