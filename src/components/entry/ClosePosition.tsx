import { useState, type FormEvent } from 'react';
import Decimal from 'decimal.js';
import { closingQuantity, parsePrice } from '../../../shared/trade-entry';
import { currency } from '../../format';
import {
  attempt,
  cents,
  Details,
  EntryModal,
  extraFields,
  KalshiHelp,
  localNow,
  Platform,
  publish,
  type Common,
  type Extra,
  type Holding,
} from './shared';

// Close (part of) an open position with everything already filled in.
export function ClosePosition({
  api,
  base,
  holding,
  platform: lastPlatform,
  onClose,
  onSaved,
}: Common & { holding: Holding; platform: string }) {
  const i = holding.instrument,
    short = Number(holding.quantity) < 0,
    all = new Decimal(holding.quantity).abs().toFixed(),
    prediction = i.kind === 'prediction';
  const [quantity, setQuantity] = useState(all),
    [price, setPrice] = useState(holding.quote?.price ?? ''),
    [platform, setPlatform] = useState(lastPlatform),
    [extra, setExtra] = useState<Extra>({ time: localNow(), note: '' }),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const preview = attempt(() => {
    const p = parsePrice(price, i.kind),
      q = new Decimal(closingQuantity(holding.quantity, quantity)).abs(),
      pnl = new Decimal(p)
        .minus(holding.averageEntry)
        .mul(q)
        .mul(i.multiplier)
        .mul(short ? -1 : 1);
    return `${short ? 'Buy back' : 'Sell'} ${q.toFixed()} at ${prediction ? cents(p) : currency(p)}${i.kind === 'perp' ? '' : ` = ${currency(q.mul(p).mul(i.multiplier))}`} · ${pnl.isNegative() ? 'loss' : 'gain'} ${currency(pnl.abs())}`;
  });
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const cleanInstrument = {
        ...i,
        label: String(i.label || '').slice(0, 140),
        ...(i.legs?.length
          ? {
              legs: i.legs.map(({ ticker, outcome, bet, tie }: any) => ({
                ticker,
                outcome,
                ...(bet ? { bet } : {}),
                ...(tie ? { tie: { ticker: tie.ticker, outcome: tie.outcome } } : {}),
              })),
            }
          : {}),
      };
      await publish(api, base, {
        type: 'trade',
        instrument: cleanInstrument,
        quantity: closingQuantity(holding.quantity, quantity),
        price: parsePrice(price, i.kind),
        platform: platform.trim(),
        note: extra.note,
        ...extraFields(extra),
      });
      await onSaved();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <EntryModal
      title={short ? 'Cover this short' : 'Sell this position'}
      intro={`${i.label}${i.outcome ? ` · ${i.outcome.toUpperCase()}` : ''}`}
      error={error}
      onClose={onClose}
    >
      <form onSubmit={submit}>
        <div className="form-grid">
          <label>
            Quantity
            <input
              required
              inputMode="decimal"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
            />
          </label>
          <label>
            {prediction ? 'Price per contract (64 or 0.64 = 64¢)' : 'Price you got (USD)'}
            <input
              required
              inputMode="decimal"
              value={price}
              onChange={(e) => setPrice(e.target.value)}
            />
          </label>
        </div>
        <p className="fine">
          <button type="button" className="quiet" onClick={() => setQuantity(all)}>
            All {all}
          </button>
          {holding.quote
            ? `Price filled in from the ${holding.stale ? 'last known' : 'latest'} quote. Change it to what you actually got.`
            : 'No live price. Enter what you actually got.'}
        </p>
        {prediction && <KalshiHelp />}
        <Platform value={platform} onChange={setPlatform} />
        <Details extra={extra} onChange={setExtra} />
        <p className="entry-preview" role="status">
          {preview || 'Enter the quantity and price.'}
        </p>
        <button className="primary" disabled={busy}>
          {busy ? 'Publishing…' : short ? 'Publish cover →' : 'Publish sale →'}
        </button>
      </form>
    </EntryModal>
  );
}
