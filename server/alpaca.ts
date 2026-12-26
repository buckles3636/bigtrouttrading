import { readFileSync } from 'node:fs';
import Decimal from 'decimal.js';
import { config } from './config.ts';
import type { Instrument, Quote } from './ledger.ts';
type Credentials = {
  key: string;
  secret: string;
  stockFeed: 'iex' | 'sip';
  optionFeed: 'indicative' | 'opra';
};
export function alpacaConfig(): Credentials | null {
  try {
    const c = JSON.parse(readFileSync(config.alpaca.credentialsFile, 'utf8'));
    if (
      typeof c.key !== 'string' ||
      !c.key ||
      typeof c.secret !== 'string' ||
      !c.secret ||
      !['iex', 'sip'].includes(c.stockFeed) ||
      !['indicative', 'opra'].includes(c.optionFeed)
    )
      return null;
    return c;
  } catch {
    return null;
  }
}
export function quoteFromAlpaca(q: any, source: string): Quote {
  if (
    !q ||
    typeof q.bp !== 'number' ||
    typeof q.ap !== 'number' ||
    !Number.isFinite(q.bp) ||
    !Number.isFinite(q.ap) ||
    q.bp < 0 ||
    q.ap <= 0 ||
    q.bp > q.ap ||
    !Number.isFinite(Date.parse(q.t)) ||
    Date.parse(q.t) > Date.now() + 60000
  )
    throw new Error('No valid two-sided Alpaca quote');
  return {
    price: new Decimal(q.bp).plus(q.ap).div(2).toString(),
    asOf: q.t,
    source,
    quality: 'market',
  };
}
export async function alpacaQuote(i: Instrument): Promise<Quote> {
  const c = alpacaConfig();
  if (!c) throw new Error('Alpaca credentials are not configured');
  const option = i.kind === 'option';
  const feed = option ? c.optionFeed : c.stockFeed;
  const path = option
    ? `/v1beta1/options/quotes/latest?symbols=${encodeURIComponent(i.providerId)}&feed=${feed}`
    : `/v2/stocks/${encodeURIComponent(i.providerId)}/quotes/latest?feed=${feed}`;
  const r = await fetch('https://data.alpaca.markets' + path, {
    headers: { 'APCA-API-KEY-ID': c.key, 'APCA-API-SECRET-KEY': c.secret },
    signal: AbortSignal.timeout(10000),
    redirect: 'error',
  });
  if (!r.ok) throw new Error(`Alpaca data HTTP ${r.status}`);
  const body = (await r.json()) as any;
  return quoteFromAlpaca(
    option ? body.quotes?.[i.providerId] : body.quote,
    `Alpaca ${feed.toUpperCase()} midpoint${feed === 'indicative' ? ' · indicative, modified quotes' : ''}`,
  );
}
