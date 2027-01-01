// The card a player checks before a trade read from a screenshot is posted.
import Decimal from 'decimal.js';

export type MatchQuality = 'exact' | 'closest' | 'check' | 'chosen' | 'none';
export type TradeStatus = 'open' | 'pending' | 'cancelled' | 'won' | 'lost' | 'cashed_out';
type Side = 'yes' | 'no';

export type Alternative = {
  ticker: string;
  title: string;
  yesLabel: string;
  yesAsk: string | null;
  noAsk: string | null;
};

export type MatchedLeg = {
  bet: string;
  matchQuality: MatchQuality;
  closestNote: string | null;
  ticker: string | null;
  outcome: Side | null;
  title: string | null;
  eventSummary: string | null;
  ambiguousGame?: boolean;
  warningNote?: string;
  kalshiError?: boolean;
  yesAsk: string | null;
  noAsk: string | null;
  yesBid: string | null;
  noBid: string | null;
  tie: { ticker: string; outcome: Side; title: string } | null;
  alternatives: Alternative[];
};

export type HandPrefill = {
  kind: string;
  symbol: string;
  side: 'buy' | 'sell';
  price: string;
  quantity: string;
  platform: string;
  optionExpiry?: string;
  optionStrike?: string;
  optionType?: string;
};

export type ReviewCard<Instrument = any> = {
  id: string;
  selected: boolean;
  action: 'buy' | 'sell';
  kind: 'stock' | 'etf' | 'option' | 'crypto' | 'perp' | 'prediction' | 'custom';
  platform: string;
  /** Shown as stake and total payout, like the slip; contracts and price are computed from them. */
  sportsbook: boolean;
  bet: string | null;
  eventSummary: string | null;
  matchQuality: MatchQuality;
  closestNote: string | null;
  instrument: Instrument | null;
  quantity: string;
  price: string;
  fee: string;
  leverage: string;
  /** What was staked, or for a cash-out what was paid out. */
  stake: string;
  payout: string;
  odds: string;
  executedAt: string | null;
  executedLocal: string | null;
  /** For a sell: how much of it the player holds. */
  maxSellQuantity: string | null;
  livePrice: string | null;
  liveSource: string | null;
  status: TradeStatus | null;
  bonusBet: boolean;
  alreadyDecided: boolean;
  warnings: string[];
  /** Doubts about the matched contract, settled when the player chooses one. */
  matchWarnings: string[];
  missingFields: string[];
  legs: MatchedLeg[];
  alternatives: Alternative[];
  prefill: HandPrefill;
};

/** Why a sell cannot be posted, or null. */
export function sellProblem(
  card: Pick<ReviewCard, 'action' | 'maxSellQuantity' | 'quantity'>,
): string | null {
  const { action, maxSellQuantity: held, quantity } = card;
  if (action !== 'sell' || held === null) return null;
  if (held === '0') return 'No matching open holding found to sell.';
  let over = false;
  try {
    over = new Decimal(quantity).abs().gt(held);
  } catch {
    // Still being typed.
  }
  return over ? `You only hold ${held}. Reduce the quantity before posting.` : null;
}

/** A card is ticked for the player only when nothing is left to fill in, check or decide. */
export const isReady = (card: ReviewCard) =>
  !!card.instrument &&
  !!card.quantity &&
  !!card.price &&
  !card.alreadyDecided &&
  card.matchQuality !== 'check' &&
  card.matchQuality !== 'none' &&
  !card.missingFields.length &&
  !card.warnings.length &&
  !card.matchWarnings.length &&
  !sellProblem(card);

/** Warns when the price paid is far from the contract's side and much closer to the other one. */
export function sideLooksWrong(
  outcome: Side,
  price: string,
  quote: Pick<Alternative, 'yesAsk' | 'noAsk'>,
): string | null {
  if (!quote.yesAsk || !quote.noAsk || !price) return null;
  const paid = Number(price);
  const side = Number(outcome === 'no' ? quote.noAsk : quote.yesAsk);
  const other = Number(outcome === 'no' ? quote.yesAsk : quote.noAsk);
  if (!(paid > 0) || !(side > 0) || !(other > 0)) return null;
  const off = Math.abs(paid - side);
  if (off < 0.15 || Math.abs(paid - other) + 0.05 >= off) return null;
  const c = (n: number) => `${(n * 100).toFixed(1)}¢`;
  return `Side may be flipped: entry ${c(paid)} is closer to ${outcome === 'no' ? 'YES' : 'NO'} (${c(other)}) than ${outcome.toUpperCase()} (${c(side)}).`;
}
