import Decimal from 'decimal.js';

export type KalshiLegTie = {
  ticker: string;
  outcome: 'yes' | 'no';
};

export type KalshiLeg = {
  ticker: string;
  outcome: 'yes' | 'no';
  bet?: string;
  tie?: KalshiLegTie;
};

export function optionSymbol(root: string, expiry: string, strike: string, type: string) {
  if (
    !/^[A-Z][A-Z0-9]{0,5}$/.test(root) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(expiry) ||
    !['call', 'put'].includes(type)
  )
    throw new Error('Check the option root, expiry and call/put');
  const encoded = new Decimal(strike).mul(1000);
  if (!encoded.isInteger() || encoded.lte(0) || encoded.gt(99999999))
    throw new Error('Option strike must fit OCC precision (up to three decimal places)');
  return (
    root +
    expiry.slice(2).replaceAll('-', '') +
    (type === 'call' ? 'C' : 'P') +
    encoded.toFixed(0).padStart(8, '0')
  );
}

/** Order-independent economic terms of a leg-based Kalshi instrument (excludes display labels). */
export function canonicalLegs(legs: readonly KalshiLeg[]) {
  return legs
    .map((l) => [
      l.ticker.toUpperCase(),
      l.outcome,
      l.tie ? l.tie.ticker.toUpperCase() : '',
      l.tie ? l.tie.outcome : '',
    ])
    .sort((a, b) => {
      const ka = a.join(':');
      const kb = b.join(':');
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
}

export function defaultLegLabel(legs: readonly KalshiLeg[]): string {
  const parts = legs.map((l) => l.bet || (l.outcome === 'no' ? `NOT ${l.ticker}` : l.ticker));
  const raw = parts.length === 1 ? parts[0] : `Parlay: ${parts.join(' + ')}`;
  return raw.length > 140 ? raw.slice(0, 137) + '...' : raw;
}
