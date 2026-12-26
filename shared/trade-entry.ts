import Decimal from 'decimal.js';
// Form input helpers. Prediction contracts cost at most $1, so anything above 1 (or marked ¢) is cents: 63.6 → 0.636.
export function parseAmount(input: string, what = 'amount') {
  const text = input
    .trim()
    .replace(/^\$/, '')
    .replaceAll(',', '')
    .replace(/^\./, '0.')
    .replace(/\.$/, '');
  if (!/^\d{1,18}(\.\d{1,12})?$/.test(text)) throw new Error(`Enter a valid ${what}`);
  return new Decimal(text);
}
export function parsePrice(input: string, kind: string) {
  const cents = /[¢c]\s*$/i.test(input),
    value = parseAmount(input.replace(/\s*[¢c]\s*$/i, ''), 'price');
  if (kind !== 'prediction') {
    if (cents) throw new Error('Enter the price in dollars');
    return value.toFixed();
  }
  const price = cents || value.gt(1) ? value.div(100) : value;
  if (price.gt(1))
    throw new Error('Prediction contracts cost at most $1. Enter 64 or 0.64 for 64¢.');
  return price.toDecimalPlaces(12).toFixed();
}
// Units bought with a dollar amount, rounded down so the recorded cost never exceeds what was entered.
export function unitsFor(dollars: string, price: string, kind: string) {
  const spent = parseAmount(dollars, 'dollar amount'),
    each = new Decimal(price);
  if (!each.gt(0)) throw new Error('Enter a price above zero, or switch to entering the quantity');
  const units = spent.div(each).toDecimalPlaces(kind === 'prediction' ? 2 : 8, Decimal.ROUND_DOWN);
  if (!units.gt(0)) throw new Error('That dollar amount is too small for this price');
  return units.toFixed();
}
// Quantity to record when closing a holding: opposite sign, never more than is held.
export function closingQuantity(held: string, input: string) {
  const have = new Decimal(held),
    units = parseAmount(input, 'quantity');
  if (!units.gt(0)) throw new Error('Enter a quantity above zero');
  if (units.gt(have.abs())) throw new Error(`You only hold ${have.abs().toFixed()}`);
  return (have.isNegative() ? units : units.neg()).toFixed();
}
// Accepts the text the Kalshi app shares, which can wrap the link in a sentence.
export function kalshiShareLink(input: string) {
  const found = /(?<![\w.@/-])(?:https:\/\/)?((?:www\.)?kalshi\.com\/[^\s"'<>]+)/i.exec(input);
  return found ? 'https://' + found[1] : null;
}
