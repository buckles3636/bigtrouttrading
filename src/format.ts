import type Decimal from 'decimal.js';
import { settings } from './settings.ts';

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const preciseDollars = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 10,
});

/** $1.50, or -$1.50 when negative. */
export const currency = (n: Decimal.Value) => dollars.format(Number(n));
export const money = (n: string | number | null) => (n === null ? 'Awaiting price' : currency(n));
/** Keeps the sub-cent digits of a recorded price. */
export const preciseMoney = (n: string) => preciseDollars.format(Number(n));
/** The price of one unit: 70.6¢ for a prediction contract, otherwise dollars. */
export const unitPrice = (n: string, kind: string) => {
  const cents = Number(n) * 100;
  return kind === 'prediction'
    ? `${Number(cents < 1 ? cents.toPrecision(2) : cents.toFixed(1))}¢`
    : preciseMoney(n);
};
/** Always carries a sign: +$0.00, −$1.50. */
export const signedCurrency = (n: number) => `${n >= 0 ? '+' : '−'}${currency(Math.abs(n))}`;

const isZero = (n: number) => dollars.format(Math.abs(n)) === '$0.00';
export const usd = (n: number) => (isZero(n) || n >= 0 ? '' : '−') + currency(Math.abs(n));
export const signedUsd = (n: number) =>
  (isZero(n) ? '' : n > 0 ? '+' : '−') + currency(Math.abs(n));
export const gainClass = (n: number) => (isZero(n) ? 'muted' : n > 0 ? 'positive' : 'negative');

/** A moment in the competition's time zone. */
export const inCompetitionTime = (time: number | string, options: Intl.DateTimeFormatOptions) =>
  new Date(time).toLocaleString('en-US', { timeZone: settings.competition.timezone, ...options });
export const when = (time: number | string) =>
  inCompetitionTime(time, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
export const dateTime = (time: string) => inCompetitionTime(time, { timeZoneName: 'short' });
export const timeOfDay = (time: string) =>
  new Date(time).toLocaleTimeString('en-US', {
    timeZone: settings.competition.timezone,
    timeZoneName: 'short',
  });
