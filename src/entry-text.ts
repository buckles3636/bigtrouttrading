import { money, unitPrice } from './format.ts';

const cashNames: Record<string, string> = {
  initial: 'Starting stake',
  rebuy: 'Rebuy',
  withdrawal: 'Withdrawal',
  return: 'Returned withdrawal',
  fee: 'Fee',
  income: 'Income',
  funding: 'Funding',
};

/** A recorded entry in one line, such as "Bought 3 BTC-USD at $64,000.00". */
export function entryText(data: any, label: string = data.instrument?.label) {
  if (data.type !== 'trade') return `${cashNames[data.type]} · ${money(data.amount)}`;
  const { quantity, price } = data;
  return `${Number(quantity) < 0 ? 'Sold' : 'Bought'} ${String(quantity).replace('-', '')} ${label} at ${unitPrice(price, data.instrument?.kind)}`;
}
