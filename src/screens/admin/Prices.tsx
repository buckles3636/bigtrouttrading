import { useState, type FormEvent } from 'react';
import { api } from '../../client';
import { localNow } from '../../components/entry/shared';
import type { Pond } from '../../types';

/** A price with evidence for an open instrument that no feed covers. */
export function Prices({
  pond,
  onSaved,
  onError,
}: {
  pond: Pond;
  onSaved: (message: string) => Promise<void>;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const instruments = new Map<string, any>();
  for (const portfolio of pond.portfolios)
    for (const h of portfolio.holdings)
      instruments.set(h.instrument.id, {
        ...h.instrument,
        priced: !!h.quote,
        stale: !!h.stale,
      });

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    onError('');
    const fields = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    try {
      await api('marks', {
        instrumentId: fields.instrumentId,
        price: fields.price,
        asOf: new Date(fields.asOf).toISOString(),
        evidence: fields.evidence,
      });
      await onSaved('Reviewed price recorded with its evidence.');
    } catch (error) {
      onError((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <div className="section-title">
        <h2>Review a valuation</h2>
      </div>
      <p className="muted">
        Record an evidence-backed price for an open instrument. Everyone holding that exact
        instrument receives the same price. Enter a per-unit price, not the total position value.
      </p>
      {instruments.size ? (
        <form onSubmit={submit}>
          <label>
            Instrument
            <select name="instrumentId" required>
              {/* Those still waiting for a price or needing review come first. */}
              {[...instruments.values()]
                .sort(
                  (a, b) =>
                    Number(a.priced) - Number(b.priced) || Number(b.stale) - Number(a.stale),
                )
                .map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.label} · {i.legs?.length > 1 ? 'parlay' : i.kind}
                    {!i.priced ? ' · no price yet' : i.stale ? ' · needs review' : ''}
                  </option>
                ))}
            </select>
          </label>
          <div className="form-grid">
            <label>
              Fair value per unit (USD)
              <input name="price" type="number" min="0" step="any" required />
            </label>
            <label>
              Valuation time (your device timezone)
              <input name="asOf" type="datetime-local" required defaultValue={localNow()} />
            </label>
          </div>
          <label>
            Evidence and valuation method
            <textarea
              name="evidence"
              required
              minLength={10}
              maxLength={2000}
              placeholder="Source URL, bid/ask, timestamp, or statement reference and the reason for this mark"
            />
          </label>
          <button className="primary" disabled={busy}>
            {busy ? 'Recording…' : 'Record reviewed valuation'}
          </button>
        </form>
      ) : (
        <p className="muted">There are no open instruments to review yet.</p>
      )}
    </section>
  );
}
