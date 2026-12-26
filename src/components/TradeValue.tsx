import { currency, signedCurrency } from '../format';

// Shared "paid vs. now/sold" summary for listed trades and Kalshi settlement rows.
export type TradeValue = {
  total: string;
  basis: string | null;
  current: string | null;
  status: 'open' | 'closed' | 'settled' | 'partly closed';
  action: 'opened' | 'closed' | 'mixed';
};
export type SettlementRow = {
  id: string;
  userId?: string;
  at: string;
  instrument: { label: string; kind: string; outcome?: string; multiplier: string };
  quantity: string;
  price: string;
  proceeds: string;
  basis: string;
  realized: string;
};
const pnlClass = (n: number) => (n > 0 ? 'positive' : n < 0 ? 'negative' : 'muted');

export function TradeValueLine({
  value,
  quantity,
}: {
  value?: TradeValue | null;
  quantity: string;
}) {
  if (!value) return null;
  const short = Number(quantity) < 0,
    total = Number(value.total);
  if (value.action === 'opened') {
    const current = value.current === null ? null : Number(value.current);
    const now =
      value.status === 'settled'
        ? 'Settled at'
        : value.status === 'partly closed'
          ? 'Units still held worth'
          : 'Now worth';
    // For a short sale, a lower current cost to cover is a gain.
    const pnl = current === null ? null : short ? total - current : current - total;
    return (
      <p className="trade-value">
        <span>
          {short ? 'Sold short for' : 'Paid'} <b>{currency(total)}</b>
        </span>
        {value.status === 'closed' ? (
          <span className="muted">Position closed · see the sale</span>
        ) : current === null ? (
          <span className="muted">Awaiting price</span>
        ) : (
          <span>
            {short ? (value.status === 'settled' ? 'Settled cost' : 'Cost to cover now') : now}{' '}
            <b>{currency(current)}</b>
            {value.status !== 'partly closed' && pnl !== null && (
              <em className={pnlClass(pnl)}> {signedCurrency(pnl)}</em>
            )}
          </span>
        )}
      </p>
    );
  }
  const basis = value.basis === null ? null : Number(value.basis);
  const pnl = basis === null ? null : short ? total - basis : basis - total;
  return (
    <p className="trade-value">
      <span>
        {short ? 'Sold for' : 'Covered for'} <b>{currency(total)}</b>
      </span>
      {basis !== null && (
        <span>
          {short ? 'Bought for' : 'Shorted for'} <b>{currency(basis)}</b>{' '}
          <em className={pnlClass(pnl!)}>{signedCurrency(pnl!)}</em>
        </span>
      )}
      {value.action === 'mixed' && <span className="muted">Also opened a new position</span>}
    </p>
  );
}

export function SettlementLine({ s }: { s: SettlementRow }) {
  const short = Number(s.quantity) < 0,
    realized = Number(s.realized);
  return (
    <p className="trade-value">
      <span>
        {short ? 'Short cost at settlement' : 'Received'} <b>{currency(s.proceeds)}</b>
      </span>
      <span>
        {short ? 'Sold short for' : 'Paid'} <b>{currency(s.basis)}</b>{' '}
        <em className={pnlClass(realized)}>{signedCurrency(realized)}</em>
      </span>
    </p>
  );
}
