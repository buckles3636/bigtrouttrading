import { useState, type FormEvent } from 'react';
import { api } from '../client';
import { when } from '../format';
import type { Pond } from '../types';

/** The current moment in the form a datetime-local input expects. */
const localNow = () =>
  new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);

/** Administrator tools: backup status and reviewed manual prices. */
export function ReviewDesk({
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
    for (const h of portfolio.holdings) instruments.set(h.instrument.id, h.instrument);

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
      {pond.backup && (
        <p role="status" className={pond.backup.healthy ? 'notice' : 'notice error'}>
          {pond.backup.healthy
            ? 'Backup and restore checks are current.'
            : 'Backup needs attention: the latest backup or restore check failed, is missing, or is overdue.'}{' '}
          {pond.backup.lastBackup && `Last backup: ${when(pond.backup.lastBackup)}.`}
        </p>
      )}
      <div className="section-title">
        <h2>Review a valuation</h2>
        <span className="pill">ADMINISTRATOR</span>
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
              {[...instruments.values()].map((i) => (
                <option key={i.id} value={i.id}>
                  {i.label} · {i.kind}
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
