// Pieces used by both the new-entry and the close-position forms.
import { useState, type ReactNode } from 'react';
import Decimal from 'decimal.js';
import type { Api } from '../../client';
import { Modal } from '../Modal';

export type Common = { api: Api; base: string; onClose: () => void; onSaved: () => Promise<void> };
export type Holding = {
  instrument: any;
  quantity: string;
  averageEntry: string;
  quote: { price: string } | null;
  stale: boolean;
};
export const cents = (v?: string | null) =>
  v == null ? '—' : `${Number(new Decimal(v).mul(100).toFixed(2))}¢`;
const platforms = [
  'Kalshi',
  'Robinhood',
  'Coinbase',
  'DraftKings',
  'Charles Schwab',
  'Fidelity',
  'Webull',
];
export const localNow = () =>
  new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
// Retain the request ID when retrying the same payload after an ambiguous network failure.
export async function publish(api: Api, base: string, data: unknown) {
  const key = base + 'trout_pending',
    serialized = JSON.stringify(data),
    pending = JSON.parse(sessionStorage.getItem(key) || 'null');
  const requestId = pending?.serialized === serialized ? pending.requestId : crypto.randomUUID();
  sessionStorage.setItem(key, JSON.stringify({ serialized, requestId }));
  await api('events', { requestId, data });
  sessionStorage.removeItem(key);
}
export function attempt(work: () => string) {
  try {
    return work();
  } catch {
    return '';
  }
}

export function EntryModal({
  title,
  intro,
  error,
  onClose,
  children,
}: {
  title: string;
  intro: string;
  error: string;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <Modal labelledBy="entry-title">
      <div className="section-title">
        <h2 id="entry-title">{title}</h2>
        <button className="quiet" onClick={onClose} aria-label="Close trade entry">
          ✕
        </button>
      </div>
      <p className="muted">{intro}</p>
      {children}
      {error && (
        <p className="notice error entry-error" role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}
export function KalshiHelp() {
  return (
    <details className="kalshi-help">
      <summary>How do I find my contracts and price in Kalshi?</summary>
      <ol>
        <li>Open your Portfolio in Kalshi and go to History (your trade history).</li>
        <li>Tap the trade you’re recording.</li>
        <li>Copy the number of contracts and the price per contract into this form.</li>
      </ol>
      <p>
        There’s no separate fee box. To count Kalshi’s fee, use total cost ÷ contracts as the price.
      </p>
    </details>
  );
}
export function Platform({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [other, setOther] = useState(!!value && !platforms.includes(value));
  return (
    <>
      <label>
        Platform
        <select
          required
          value={other ? 'other' : value}
          onChange={(e) => {
            const o = e.target.value === 'other';
            setOther(o);
            onChange(o ? '' : e.target.value);
          }}
        >
          <option value="">Choose…</option>
          {platforms.map((p) => (
            <option key={p}>{p}</option>
          ))}
          <option value="other">Other…</option>
        </select>
      </label>
      {other && (
        <label>
          Platform name
          <input required maxLength={80} value={value} onChange={(e) => onChange(e.target.value)} />
        </label>
      )}
    </>
  );
}
export type Extra = { time: string; note: string };
export function Details({
  extra,
  onChange,
  open,
  children,
}: {
  extra: Extra;
  onChange: (e: Extra) => void;
  open?: boolean;
  children?: ReactNode;
}) {
  return (
    <details className="entry-details" open={open}>
      <summary>Time and notes {!open && <span className="muted">(optional)</span>}</summary>
      {children}
      <label>
        Execution time
        <input
          type="datetime-local"
          required
          value={extra.time}
          onChange={(e) => onChange({ ...extra, time: e.target.value })}
        />
      </label>
      <label>
        Notes
        <textarea
          maxLength={1000}
          value={extra.note}
          onChange={(e) => onChange({ ...extra, note: e.target.value })}
          placeholder="Useful details for everyone following the trade"
        />
      </label>
    </details>
  );
}
export const extraFields = (x: Extra) => ({ fee: '0', executedAt: new Date(x.time).toISOString() });
