import { createHash } from 'node:crypto';
import Decimal from 'decimal.js';
import { z } from 'zod';
import type { Terms } from '../shared/competition.ts';
import { canonicalLegs, defaultLegLabel, type KalshiLeg } from '../shared/instruments.ts';

export function legsHash(legs: readonly KalshiLeg[], stakeBack?: string): string {
  const payload = JSON.stringify({
    legs: canonicalLegs(legs),
    stakeBack: stakeBack ? new Decimal(stakeBack).toFixed() : null,
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

export const legInstrumentId = (legs: readonly KalshiLeg[], stakeBack?: string) =>
  `kalshi:legs:${legsHash(legs, stakeBack)}`;

export const legProviderId = (legs: readonly KalshiLeg[], stakeBack?: string) =>
  `LEGS-${legsHash(legs, stakeBack)}`;

export function buildLegInstrument(options: {
  legs: KalshiLeg[];
  stakeBack?: string;
  label?: string;
}) {
  const legs = options.legs.map((l) => ({
    ticker: l.ticker.toUpperCase(),
    outcome: l.outcome,
    ...(l.bet ? { bet: l.bet.trim().slice(0, 140) } : {}),
    ...(l.tie ? { tie: { ticker: l.tie.ticker.toUpperCase(), outcome: l.tie.outcome } } : {}),
  }));
  const stakeBack = options.stakeBack ? new Decimal(options.stakeBack).toFixed() : undefined;
  const label = (options.label?.trim() || defaultLegLabel(legs)).slice(0, 140);
  return {
    id: legInstrumentId(legs, stakeBack),
    label,
    kind: 'prediction' as const,
    multiplier: '1',
    currency: 'USD' as const,
    provider: 'kalshi' as const,
    providerId: legProviderId(legs, stakeBack),
    legs,
    ...(stakeBack ? { stakeBack } : {}),
  };
}

const decimal = z.string().regex(/^-?\d{1,18}(\.\d{1,12})?$/);
const positive = decimal.refine((x) => new Decimal(x).gt(0), 'Must be positive');
const nonnegative = decimal.refine((x) => new Decimal(x).gte(0), 'Must not be negative');
const kalshiTickerId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,140}$/, 'Kalshi requires an exact contract ticker');
export const kalshiLegSchema = z
  .object({
    ticker: kalshiTickerId,
    outcome: z.enum(['yes', 'no']),
    bet: z.string().trim().min(1).max(140).optional(),
    tie: z
      .object({
        ticker: kalshiTickerId,
        outcome: z.enum(['yes', 'no']),
      })
      .optional(),
  })
  .superRefine((leg, c) => {
    if (leg.tie) {
      if (leg.tie.ticker.toUpperCase() === leg.ticker.toUpperCase())
        c.addIssue({ code: 'custom', message: 'Tie contract must differ from the main contract' });
      if (leg.tie.outcome !== leg.outcome)
        c.addIssue({ code: 'custom', message: 'Tie contract must use the same outcome side' });
    }
  });
export const instrumentSchema = z
  .object({
    id: z.string().min(1).max(180).optional(),
    label: z.string().min(1).max(140),
    kind: z.enum(['stock', 'etf', 'option', 'crypto', 'prediction', 'custom', 'perp']),
    multiplier: positive.default('1'),
    currency: z.literal('USD').default('USD'),
    provider: z
      .enum(['manual', 'coinbase', 'kalshi', 'alpaca', 'coinbase_futures'])
      .default('manual'),
    providerId: z.string().max(180).default(''),
    outcome: z.enum(['yes', 'no']).optional(),
    legs: z.array(kalshiLegSchema).min(1).max(20).optional(),
    stakeBack: positive
      .refine((x) => new Decimal(x).lte(1), 'Stake back must be at most 1')
      .optional(),
    expiry: z.string().date().optional(),
    strike: positive.optional(),
    optionType: z.enum(['call', 'put']).optional(),
  })
  .superRefine((v, c) => {
    // A Kalshi link saved as a manual item never gets a price or settlement, which blanks the player's whole total.
    if (v.provider === 'manual' && /kalshi\.com/i.test((v.id ?? '') + ' ' + v.label))
      c.addIssue({
        code: 'custom',
        message:
          'This is a Kalshi link. Set Instrument type to prediction and Price feed to Kalshi contract, then load the link so the bet is priced and settles automatically.',
      });
    if (v.kind === 'option' && (!v.expiry || !v.strike || !v.optionType))
      c.addIssue({ code: 'custom', message: 'Options require expiry, strike and call/put' });
    const hasLegs = !!v.legs?.length;
    if (hasLegs) {
      if (v.kind !== 'prediction' || v.provider !== 'kalshi')
        c.addIssue({ code: 'custom', message: 'Legs are only supported on Kalshi predictions' });
      if (v.outcome)
        c.addIssue({
          code: 'custom',
          message: 'Leg-based positions record each outcome on its leg',
        });
      const tickers = new Set(v.legs!.map((l) => l.ticker.toUpperCase()));
      if (tickers.size !== v.legs!.length)
        c.addIssue({ code: 'custom', message: 'Parlay legs must use distinct Kalshi contracts' });
      if (v.legs!.length === 1) {
        if (!v.legs![0].tie || !v.stakeBack)
          c.addIssue({
            code: 'custom',
            message: 'A single-leg instrument requires a tie contract and stakeBack',
          });
      } else if (v.stakeBack) {
        c.addIssue({ code: 'custom', message: 'stakeBack applies only to single whole-line bets' });
      }
      const expectedId = legInstrumentId(v.legs!, v.stakeBack);
      const expectedProviderId = legProviderId(v.legs!, v.stakeBack);
      if (v.id && v.id !== expectedId)
        c.addIssue({
          code: 'custom',
          message: 'Leg-based instrument ID does not match its terms',
        });
      if (v.providerId && v.providerId !== expectedProviderId)
        c.addIssue({
          code: 'custom',
          message: 'Leg-based providerId does not match its terms',
        });
    } else {
      if (!v.id) c.addIssue({ code: 'custom', message: 'Instrument ID is required' });
      if (v.id?.startsWith('kalshi:legs:'))
        c.addIssue({
          code: 'custom',
          message: 'kalshi:legs: IDs are reserved for leg-based positions',
        });
      if (/^LEGS-/i.test(v.providerId))
        c.addIssue({
          code: 'custom',
          message: 'LEGS- provider IDs are reserved for leg-based positions',
        });
      if (v.stakeBack)
        c.addIssue({ code: 'custom', message: 'stakeBack requires a whole-line tie leg' });
      if (v.kind === 'prediction' && !v.outcome)
        c.addIssue({ code: 'custom', message: 'Prediction contracts require an outcome' });
    }
    if (
      v.provider === 'coinbase' &&
      (v.kind !== 'crypto' || !/^[A-Z0-9]{1,30}-USD$/.test(v.providerId))
    )
      c.addIssue({
        code: 'custom',
        message: 'Coinbase requires a crypto USD pair such as BTC-USD',
      });
    if (
      v.provider === 'kalshi' &&
      !hasLegs &&
      (v.kind !== 'prediction' || !/^[A-Za-z0-9_-]{1,140}$/.test(v.providerId))
    )
      c.addIssue({ code: 'custom', message: 'Kalshi requires an exact contract ticker' });
    if (
      v.provider === 'alpaca' &&
      (!['stock', 'etf', 'option'].includes(v.kind) || !/^[A-Z0-9.]{1,32}$/.test(v.providerId))
    )
      c.addIssue({
        code: 'custom',
        message: 'Alpaca requires a stock ticker or exact option contract symbol',
      });
    if (v.provider === 'alpaca' && v.kind === 'option') {
      const match = /^([A-Z][A-Z0-9]{0,5})(\d{6})([CP])(\d{8})$/.exec(v.providerId);
      if (
        !match ||
        match[2] !== v.expiry?.slice(2).replaceAll('-', '') ||
        match[3] !== (v.optionType === 'call' ? 'C' : 'P') ||
        !new Decimal(match?.[4] || 0).div(1000).eq(v.strike || 0)
      )
        c.addIssue({
          code: 'custom',
          message: 'Alpaca option symbol must match expiry, strike and call/put',
        });
    }
    if (v.kind === 'perp' && v.provider !== 'coinbase_futures')
      c.addIssue({
        code: 'custom',
        message: 'Perpetual futures require the Coinbase futures feed',
      });
    if (
      v.provider === 'coinbase_futures' &&
      (v.kind !== 'perp' || !/^[A-Z0-9-]{1,80}$/.test(v.providerId))
    )
      c.addIssue({ code: 'custom', message: 'Select a Coinbase futures contract' });
    if (!['option', 'perp'].includes(v.kind) && v.multiplier !== '1')
      c.addIssue({
        code: 'custom',
        message: 'Only options use a contract multiplier in this release',
      });
  })
  .transform((v) => {
    if (!v.legs?.length) return { ...v, id: v.id! };
    const legs = v.legs.map((l) => ({
      ticker: l.ticker.toUpperCase(),
      outcome: l.outcome,
      ...(l.bet ? { bet: l.bet } : {}),
      ...(l.tie ? { tie: { ticker: l.tie.ticker.toUpperCase(), outcome: l.tie.outcome } } : {}),
    }));
    const stakeBack = v.stakeBack ? new Decimal(v.stakeBack).toFixed() : undefined;
    return {
      ...v,
      id: legInstrumentId(legs, stakeBack),
      providerId: legProviderId(legs, stakeBack),
      legs,
      ...(stakeBack ? { stakeBack } : {}),
    };
  });
export const eventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('trade'),
    instrument: instrumentSchema,
    quantity: decimal.refine((x) => !new Decimal(x).isZero()),
    price: nonnegative,
    fee: nonnegative.default('0'),
    leverage: positive
      .refine(
        (x) => new Decimal(x).gte(1) && new Decimal(x).lte(1000),
        'Leverage must be between 1 and 1000',
      )
      .optional(),
    margin: nonnegative.optional(),
    platform: z.string().min(1).max(80),
    bet: z.string().trim().min(1).max(200).optional(),
    executedAt: z.string().datetime({ offset: true }),
    note: z.string().max(1000).default(''),
  }),
  z.object({
    type: z.literal('funding'),
    amount: decimal.refine((x) => !new Decimal(x).isZero()),
    note: z.string().trim().min(3).max(1000),
  }),
  z.object({
    type: z.enum(['initial', 'rebuy', 'withdrawal', 'return', 'fee', 'income']),
    amount: positive,
    note: z.string().max(1000).default(''),
  }),
]);
export type Entry = z.infer<typeof eventSchema>;
export type Instrument = z.infer<typeof instrumentSchema>;
export type Quote = {
  price: string;
  asOf: string;
  source: string;
  quality: 'market' | 'manual';
  receivedAt?: string;
};
export type Event = {
  id: string;
  userId: string;
  publishedAt: string;
  voidedAt?: string | null;
  voidReason?: string | null;
  data: Entry;
  /** Set on entries the admin added or corrected. */
  byAdmin?: boolean;
  createdReason?: string | null;
  recordedAt?: Date | null;
  /** The entry this one corrects. */
  replaces?: string | null;
  voidedByAdmin?: boolean;
};
/** Accounts without a starting stake, such as the admin's, do not take part. */
export const isPlayer = (events: Event[] | undefined) =>
  !!events?.some((e) => e.data.type === 'initial' && !e.voidedAt);
// US equity/option prices don't move outside the regular session (Mon–Fri 9:30–16:00 New York), so the last
// quote from the latest session stays valid overnight and on weekends. Holidays are conservatively treated as stale.
const newYork = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  weekday: 'short',
  hourCycle: 'h23',
});
function nyClock(t: number) {
  const parts = Object.fromEntries(
    newYork.formatToParts(new Date(t)).map((x) => [x.type, x.value]),
  );
  return {
    y: +parts.year,
    m: +parts.month,
    d: +parts.day,
    minutes: +parts.hour * 60 + +parts.minute,
    weekday: parts.weekday as string,
    offset:
      Date.UTC(
        +parts.year,
        +parts.month - 1,
        +parts.day,
        +parts.hour,
        +parts.minute,
        +parts.second,
      ) -
      Math.floor(t / 1000) * 1000,
  };
}
const weekend = (w: string) => w === 'Sat' || w === 'Sun';
export function lastSessionOpen(now: number) {
  const c = nyClock(now);
  let day = Date.UTC(c.y, c.m - 1, c.d);
  if (weekend(c.weekday) || c.minutes < 570) day -= 86400000;
  for (;;) {
    const w = new Date(day).getUTCDay();
    if (w !== 0 && w !== 6) break;
    day -= 86400000;
  }
  const guess = day + 570 * 60000;
  return guess - nyClock(guess).offset;
}
export function marketOpen(now: number) {
  const c = nyClock(now);
  return !weekend(c.weekday) && c.minutes >= 570 && c.minutes < 960;
}
export function quoteStale(i: Instrument, quote: Quote | undefined, now: number) {
  if (!quote) return true;
  const age = now - Date.parse(quote.asOf);
  if (age <= 120000) return false;
  if (i.provider === 'alpaca' && ['stock', 'etf', 'option'].includes(i.kind) && !marketOpen(now))
    return Date.parse(quote.asOf) < lastSessionOpen(now);
  return true;
}
export function instrumentKey(i: Instrument) {
  const base = [
    i.id,
    i.kind,
    i.multiplier,
    i.currency,
    i.provider,
    i.providerId,
    i.outcome ?? '',
    i.expiry ?? '',
    i.strike ?? '',
    i.optionType ?? '',
  ];
  if (!i.legs?.length && !i.stakeBack) return JSON.stringify(base);
  return JSON.stringify([
    ...base,
    canonicalLegs(i.legs ?? []),
    i.stakeBack ? new Decimal(i.stakeBack).toFixed() : '',
  ]);
}
export function calculate(
  events: Event[],
  terms: Terms,
  quotes: Record<string, Quote> = {},
  now = Date.now(),
) {
  let cash = new Decimal(0),
    capital = new Decimal(0),
    withdrawn = new Decimal(0),
    fees = new Decimal(0),
    initials = 0,
    rebuys = 0,
    rebuyTotal = new Decimal(0);
  const positions = new Map<
    string,
    { instrument: Instrument; quantity: Decimal; cost: Decimal; realized: Decimal; margin: Decimal }
  >();
  for (const { data: e } of events.filter((e) => !e.voidedAt)) {
    if (e.type === 'trade') {
      const q = new Decimal(e.quantity),
        p = new Decimal(e.price),
        m = new Decimal(e.instrument.multiplier);
      let pos = positions.get(e.instrument.id);
      if (pos && instrumentKey(pos.instrument) !== instrumentKey(e.instrument))
        throw new Error('Instrument metadata conflicts with earlier trades');
      if (!pos) {
        pos = {
          instrument: e.instrument,
          quantity: new Decimal(0),
          cost: new Decimal(0),
          realized: new Decimal(0),
          margin: new Decimal(0),
        };
        positions.set(e.instrument.id, pos);
      }
      const old = pos.quantity,
        avg = old.isZero() ? new Decimal(0) : pos.cost.div(old),
        derivative = e.instrument.kind === 'perp';
      if (derivative && !p.gt(0)) throw new Error('Futures execution price must be positive');
      if (derivative && !q.isInteger())
        throw new Error('Coinbase US futures quantity must be whole contracts');
      const sameDirection = old.isZero() || old.isPositive() === q.isPositive();
      const closing = sameDirection ? new Decimal(0) : Decimal.min(old.abs(), q.abs());
      const opening = q.abs().minus(closing);
      if (derivative) {
        if (opening.gt(0) && !e.leverage && e.margin === undefined)
          throw new Error('Enter leverage or margin for new futures exposure');
        if (closing.gt(0))
          pos.margin = pos.margin.mul(new Decimal(1).minus(closing.div(old.abs())));
        if (opening.gt(0)) {
          const added =
            e.margin !== undefined ? new Decimal(e.margin) : opening.mul(p).mul(m).div(e.leverage!);
          if (!added.gt(0)) throw new Error('Margin for new exposure must be positive');
          pos.margin = pos.margin.plus(added);
        }
      }
      if (old.isZero() || old.isPositive() === q.isPositive()) pos.cost = pos.cost.plus(q.mul(p));
      else {
        const closed = Decimal.min(old.abs(), q.abs());
        const realized = p
          .minus(avg)
          .mul(closed)
          .mul(old.isPositive() ? 1 : -1)
          .mul(m);
        pos.realized = pos.realized.plus(realized);
        if (derivative) cash = cash.plus(realized);
        const next = old.plus(q);
        pos.cost = next.isZero()
          ? new Decimal(0)
          : next.isPositive() === old.isPositive()
            ? next.mul(avg)
            : next.mul(p);
      }
      pos.quantity = old.plus(q);
      if (e.instrument.legs?.length && pos.quantity.lt(0))
        throw new Error('Cannot hold a negative quantity of a leg-based position');
      cash = derivative ? cash.minus(e.fee) : cash.minus(q.mul(p).mul(m)).minus(e.fee);
      fees = fees.plus(e.fee);
    } else {
      const amount = new Decimal(e.amount);
      if (e.type === 'initial') {
        if (++initials > 1 || !amount.eq(terms.stake))
          throw new Error(`Exactly one initial $${terms.stake} contribution is allowed`);
        cash = cash.plus(amount);
        capital = capital.plus(amount);
      }
      if (e.type === 'rebuy') {
        rebuys++;
        rebuyTotal = rebuyTotal.plus(amount);
        cash = cash.plus(amount);
        capital = capital.plus(amount);
      }
      if (e.type === 'withdrawal') {
        cash = cash.minus(amount);
        withdrawn = withdrawn.plus(amount);
      }
      if (e.type === 'return') {
        if (amount.gt(withdrawn)) throw new Error('Return exceeds competition money withdrawn');
        cash = cash.plus(amount);
        withdrawn = withdrawn.minus(amount);
      }
      if (e.type === 'funding') cash = cash.plus(amount);
      if (e.type === 'income') cash = cash.plus(amount);
      if (e.type === 'fee') {
        cash = cash.minus(amount);
        fees = fees.plus(amount);
      }
    }
  }
  // Kalshi pays $1/$0 per contract at final settlement and removes the position. Close such positions at
  // the settlement price: proceeds go to cash (shorts pay out), P&L moves to realized. No ledger events are written.
  const settled: {
    instrument: Instrument;
    quantity: string;
    price: string;
    proceeds: string;
    realized: string;
    settledAt: string;
  }[] = [];
  for (const pos of positions.values()) {
    const quote = quotes[pos.instrument.id];
    if (
      pos.quantity.isZero() ||
      pos.instrument.provider !== 'kalshi' ||
      quote?.source !== 'Kalshi settlement' ||
      quote.quality !== 'market'
    )
      continue;
    const price = new Decimal(quote.price),
      m = new Decimal(pos.instrument.multiplier),
      proceeds = pos.quantity.mul(price).mul(m);
    const realized = proceeds.minus(pos.cost.mul(m));
    cash = cash.plus(proceeds);
    pos.realized = pos.realized.plus(realized);
    settled.push({
      instrument: pos.instrument,
      quantity: pos.quantity.toString(),
      price: price.toString(),
      proceeds: proceeds.toString(),
      realized: realized.toString(),
      settledAt: quote.asOf,
    });
    pos.quantity = new Decimal(0);
    pos.cost = new Decimal(0);
  }
  let marked = cash,
    complete = true;
  const holdings = [...positions.values()]
    .filter((p) => !p.quantity.isZero())
    .map((p) => {
      const quote = quotes[p.instrument.id];
      const notional = quote
        ? p.quantity.abs().mul(quote.price).mul(p.instrument.multiplier)
        : null;
      const unrealized = quote
        ? new Decimal(quote.price).mul(p.quantity).minus(p.cost).mul(p.instrument.multiplier)
        : null;
      const value =
        p.instrument.kind === 'perp'
          ? unrealized
          : quote
            ? p.quantity.mul(quote.price).mul(p.instrument.multiplier)
            : null;
      if (value) marked = marked.plus(value);
      else complete = false;
      return {
        instrument: p.instrument,
        quantity: p.quantity.toString(),
        averageEntry: p.cost.div(p.quantity).toString(),
        realized: p.realized.toString(),
        value: value?.toString() ?? null,
        unrealized: unrealized?.toString() ?? null,
        notional: p.instrument.kind === 'option' ? null : (notional?.toString() ?? null),
        margin: p.instrument.kind === 'perp' ? p.margin.toString() : null,
        leverage:
          p.instrument.kind === 'perp' && notional && p.margin.gt(0)
            ? notional.div(p.margin).toString()
            : null,
        quote: quote ?? null,
        stale: quoteStale(p.instrument, quote, now),
      };
    });
  const committedMargin = [...positions.values()].reduce(
    (sum, p) => sum.plus(p.margin),
    new Decimal(0),
  );
  const grossNotional = holdings.every((h) => h.notional !== null)
    ? holdings.reduce((sum, h) => sum.plus(h.notional!), new Decimal(0))
    : null;
  const rebuyRequired =
    complete && holdings.every((h) => !h.stale)
      ? marked.plus(withdrawn).lt(terms.rebuyBelow)
      : null;
  return {
    invested: complete ? marked.minus(cash.minus(committedMargin)).toString() : null,
    rebuyTotal: rebuyTotal.toString(),
    rebuys,
    buyInNumber: initials + rebuys,
    rebuyAmount:
      rebuyRequired === true
        ? new Decimal(terms.stake).minus(marked.plus(withdrawn)).toString()
        : null,
    settled,
    committedMargin: committedMargin.toString(),
    uncommittedCash: cash.minus(committedMargin).toString(),
    grossNotional: grossNotional?.toString() ?? null,
    cash: cash.toString(),
    capital: capital.toString(),
    withdrawn: withdrawn.toString(),
    fees: fees.toString(),
    equity: complete ? marked.toString() : null,
    prizeValue: complete ? marked.plus(withdrawn).toString() : null,
    rebuyRequired,
    profit: complete ? marked.plus(withdrawn).minus(capital).toString() : null,
    holdings,
    complete,
    provisional: true,
  };
}

// Display values for each reported trade, replayed with the same average-cost rules as calculate():
// total = |quantity| × price × multiplier; opening trades show what those units are worth now (or at Kalshi
// settlement); closing trades show the average cost basis of the units they closed. Settled Kalshi
// positions become synthetic "sold" rows; nothing is written to the ledger.
export type TradeValue = {
  total: string;
  basis: string | null;
  current: string | null;
  status: 'open' | 'closed' | 'settled' | 'partly closed';
  action: 'opened' | 'closed' | 'mixed';
};
export type Settlement = {
  id: string;
  userId: string;
  at: string;
  instrument: Instrument;
  quantity: string;
  price: string;
  proceeds: string;
  basis: string;
  realized: string;
};
export function tradeBook(
  events: Event[],
  quotes: Record<string, Quote> = {},
  settledAt: Record<string, string> = {},
) {
  const values: Record<string, TradeValue> = {},
    settlements: Settlement[] = [];
  const positions = new Map<
    string,
    {
      instrument: Instrument;
      quantity: Decimal;
      cost: Decimal;
      opens: { id: string; quantity: Decimal; original: Decimal }[];
    }
  >();
  for (const e of events) {
    if (e.voidedAt || e.data.type !== 'trade') continue;
    const d = e.data,
      q = new Decimal(d.quantity),
      p = new Decimal(d.price),
      m = new Decimal(d.instrument.multiplier);
    let pos = positions.get(d.instrument.id);
    if (!pos) {
      pos = { instrument: d.instrument, quantity: new Decimal(0), cost: new Decimal(0), opens: [] };
      positions.set(d.instrument.id, pos);
    }
    const old = pos.quantity,
      avg = old.isZero() ? new Decimal(0) : pos.cost.div(old);
    const closing =
      old.isZero() || old.isPositive() === q.isPositive()
        ? new Decimal(0)
        : Decimal.min(old.abs(), q.abs());
    const opening = q.abs().minus(closing);
    const total = q.abs().mul(p).mul(m);
    values[e.id] = {
      total: total.toString(),
      basis: closing.gt(0) ? closing.mul(avg.abs()).mul(m).toString() : null,
      current: null,
      status: 'closed',
      action: closing.gt(0) ? (opening.gt(0) ? 'mixed' : 'closed') : 'opened',
    };
    if (closing.gt(0)) {
      // Remove closed units from the oldest still-open lots so their rows show what is actually left.
      let left = closing;
      for (const lot of pos.opens) {
        if (left.isZero()) break;
        const take = Decimal.min(lot.quantity, left);
        lot.quantity = lot.quantity.minus(take);
        left = left.minus(take);
      }
      pos.opens = pos.opens.filter((l) => l.quantity.gt(0));
    }
    if (closing.gt(0) && opening.isZero()) {
      const next = old.plus(q);
      pos.cost = next.isZero() ? new Decimal(0) : next.mul(avg);
    } else if (closing.gt(0)) {
      pos.cost = old.plus(q).mul(p);
      pos.opens = [];
    } else pos.cost = pos.cost.plus(q.mul(p));
    pos.quantity = old.plus(q);
    if (opening.gt(0)) pos.opens.push({ id: e.id, quantity: opening, original: opening });
  }
  for (const pos of positions.values()) {
    const quote = quotes[pos.instrument.id],
      m = new Decimal(pos.instrument.multiplier);
    const settled =
      !pos.quantity.isZero() &&
      pos.instrument.provider === 'kalshi' &&
      quote?.source === 'Kalshi settlement' &&
      quote.quality === 'market';
    for (const lot of pos.opens) {
      const v = values[lot.id];
      v.status = settled ? 'settled' : lot.quantity.lt(lot.original) ? 'partly closed' : 'open';
      if (quote && pos.instrument.kind !== 'perp')
        v.current = lot.quantity.mul(quote.price).mul(m).toString();
    }
    if (settled) {
      const price = new Decimal(quote.price),
        proceeds = pos.quantity.mul(price).mul(m),
        basis = pos.cost.mul(m);
      settlements.push({
        id: 'settlement:' + pos.instrument.id,
        userId: events[0]?.userId ?? '',
        at: settledAt[pos.instrument.id] ?? quote.asOf,
        instrument: pos.instrument,
        quantity: pos.quantity.toString(),
        price: price.toString(),
        proceeds: proceeds.abs().toString(),
        basis: basis.abs().toString(),
        realized: proceeds.minus(basis).toString(),
      });
    }
  }
  return { values, settlements };
}

// One entry per position lifecycle: opens when an instrument goes from flat to held, closes when it returns to
// flat (sale/cover) or Kalshi settles it. Reversals through zero close one position and open the next.
export type Position = {
  id: string;
  instrument: Instrument;
  side: 'long' | 'short';
  status: 'open' | 'closed' | 'settled';
  openedAt: string;
  closedAt: string | null;
  opened: string;
  openTotal: string;
  closed: string;
  closeTotal: string;
  quantity: string;
  currentValue: string | null;
  fees: string;
  realized: string;
  unrealized: string | null;
  opens: number;
  closes: number;
  platforms: string[];
  bets?: string[];
  tradeIds: string[];
};
export function positionBook(
  events: Event[],
  quotes: Record<string, Quote> = {},
  settledAt: Record<string, string> = {},
) {
  type Open = {
    p: Position;
    qty: Decimal;
    cost: Decimal;
    opened: Decimal;
    openTotal: Decimal;
    closed: Decimal;
    closeTotal: Decimal;
    fees: Decimal;
    realized: Decimal;
  };
  const done: Position[] = [],
    live = new Map<string, Open>();
  const fresh = (e: Event, i: Instrument, side: 'long' | 'short'): Open => ({
    p: {
      id: e.id,
      instrument: i,
      side,
      status: 'open',
      openedAt: (e.data as any).executedAt,
      closedAt: null,
      opened: '0',
      openTotal: '0',
      closed: '0',
      closeTotal: '0',
      quantity: '0',
      currentValue: null,
      fees: '0',
      realized: '0',
      unrealized: null,
      opens: 0,
      closes: 0,
      platforms: [],
      tradeIds: [],
    },
    qty: new Decimal(0),
    cost: new Decimal(0),
    opened: new Decimal(0),
    openTotal: new Decimal(0),
    closed: new Decimal(0),
    closeTotal: new Decimal(0),
    fees: new Decimal(0),
    realized: new Decimal(0),
  });
  const finish = (o: Open, status: Position['status'], at: string | null) => {
    const m = new Decimal(o.p.instrument.multiplier);
    Object.assign(o.p, {
      status,
      closedAt: status === 'open' ? null : at,
      opened: o.opened.toString(),
      openTotal: o.openTotal.toString(),
      closed: o.closed.toString(),
      closeTotal: o.closeTotal.toString(),
      quantity: o.qty.toString(),
      fees: o.fees.toString(),
      realized: o.realized.toString(),
    });
    if (status === 'open') {
      const q = quotes[o.p.instrument.id];
      if (q && o.p.instrument.kind !== 'perp') {
        const v = o.qty.mul(q.price).mul(m);
        o.p.currentValue = v.abs().toString();
        o.p.unrealized = v.minus(o.cost.mul(m)).toString();
      }
    }
    done.push(o.p);
  };
  for (const e of events) {
    if (e.voidedAt || e.data.type !== 'trade') continue;
    const d = e.data,
      i = d.instrument,
      m = new Decimal(i.multiplier);
    let q = new Decimal(d.quantity);
    const p = new Decimal(d.price);
    let o = live.get(i.id);
    let fee = new Decimal(d.fee);
    while (!q.isZero()) {
      if (!o) {
        o = fresh(e, i, q.isPositive() ? 'long' : 'short');
        live.set(i.id, o);
      }
      if (!o.p.tradeIds.includes(e.id)) {
        o.p.tradeIds.push(e.id);
        if (!o.p.platforms.includes(d.platform)) o.p.platforms.push(d.platform);
        if (d.bet) {
          o.p.bets ??= [];
          if (!o.p.bets.includes(d.bet)) o.p.bets.push(d.bet);
        }
      }
      o.fees = o.fees.plus(fee);
      fee = new Decimal(0);
      const same = o.qty.isZero() || o.qty.isPositive() === q.isPositive();
      if (same) {
        o.qty = o.qty.plus(q);
        o.cost = o.cost.plus(q.mul(p));
        o.opened = o.opened.plus(q.abs());
        o.openTotal = o.openTotal.plus(q.abs().mul(p).mul(m));
        o.p.opens++;
        q = new Decimal(0);
      } else {
        const take = Decimal.min(o.qty.abs(), q.abs()),
          sign = o.qty.isPositive() ? 1 : -1,
          avg = o.cost.div(o.qty);
        o.realized = o.realized.plus(p.minus(avg).mul(take).mul(sign).mul(m));
        o.cost = o.cost.minus(avg.mul(take).mul(sign));
        o.qty = o.qty.minus(take.mul(sign));
        o.closed = o.closed.plus(take);
        o.closeTotal = o.closeTotal.plus(take.mul(p).mul(m));
        o.p.closes++;
        q = q.plus(take.mul(sign));
        if (o.qty.isZero()) {
          finish(o, 'closed', d.executedAt);
          live.delete(i.id);
          o = undefined;
        }
      }
    }
  }
  for (const o of live.values()) {
    const q = quotes[o.p.instrument.id],
      m = new Decimal(o.p.instrument.multiplier);
    if (
      o.p.instrument.provider === 'kalshi' &&
      q?.source === 'Kalshi settlement' &&
      q.quality === 'market'
    ) {
      const price = new Decimal(q.price),
        sign = o.qty.isPositive() ? 1 : -1,
        avg = o.cost.div(o.qty);
      o.realized = o.realized.plus(price.minus(avg).mul(o.qty.abs()).mul(sign).mul(m));
      o.closed = o.closed.plus(o.qty.abs());
      o.closeTotal = o.closeTotal.plus(o.qty.abs().mul(price).mul(m));
      o.cost = new Decimal(0);
      o.qty = new Decimal(0);
      finish(o, 'settled', settledAt[o.p.instrument.id] ?? q.asOf);
    } else finish(o, 'open', null);
  }
  return done.sort(
    (a, b) =>
      Date.parse(b.closedAt ?? b.openedAt) - Date.parse(a.closedAt ?? a.openedAt) ||
      Date.parse(b.openedAt) - Date.parse(a.openedAt),
  );
}
