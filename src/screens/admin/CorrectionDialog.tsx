import { useState, type FormEvent, type ReactNode } from 'react';
import { parseAmount, parsePrice } from '../../../shared/trade-entry';
import { api, base } from '../../client';
import { Modal } from '../../components/Modal';
import { TradeForm } from '../../components/entry/TradeEntry';
import { entryText } from '../../entry-text';
import { gainClass, money, signedUsd } from '../../format';
import type { Pond } from '../../types';
import { useAdmin, type AdminEntry, type Effect, type Standing } from './data';

export type Target =
  { action: 'create'; userId?: string } | { action: 'edit' | 'delete'; entry: AdminEntry };
type Change = { action: string; reason: string; [field: string]: unknown };
/** `lines` say what was there and what will be. */
type Propose = (change: Change, lines: { was?: string; now?: string }) => Promise<void>;
type Named = { instrument: any; label: string };

const cashTypes: [string, string][] = [
  ['rebuy', 'Rebuy'],
  ['withdrawal', 'Withdrawal'],
  ['return', 'Returned withdrawal'],
  ['fee', 'Fee'],
  ['income', 'Income'],
  ['funding', 'Funding'],
];

function Reason({ value, onChange }: { value: string; onChange: (reason: string) => void }) {
  return (
    <label>
      Reason
      <input
        required
        minLength={3}
        maxLength={300}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Everyone sees this next to the entry"
      />
    </label>
  );
}

function AddForm({
  pond,
  userId: firstUser = '',
  propose,
  onError,
}: {
  pond: Pond;
  userId?: string;
  propose: Propose;
  onError: (message: string) => void;
}) {
  const [userId, setUserId] = useState(firstUser);
  const [reason, setReason] = useState('');
  return (
    <TradeForm
      api={api}
      base={base}
      alpaca={pond.alpacaConfigured}
      holdings={pond.portfolios.find((p) => p.id === userId)?.holdings ?? []}
      cashTypes={cashTypes}
      timed
      marginLimit={null}
      marginOf="the player’s total value at that moment"
      submit={['Preview →', 'Working it out…']}
      footnote="Nothing is saved yet. You see what it does first."
      onError={onError}
      onEntry={(data, at) =>
        propose(
          { action: 'create', userId, data, reason: reason.trim(), ...(at ? { at } : {}) },
          { now: entryText(data) },
        )
      }
      lead={
        <label>
          Player
          <select required value={userId} onChange={(e) => setUserId(e.target.value)}>
            <option value="">Choose…</option>
            {pond.portfolios.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      }
    >
      <Reason value={reason} onChange={setReason} />
    </TradeForm>
  );
}

/** A small form of its own: checks the fields, then asks for the preview. */
function ReasonedForm({
  build,
  onError,
  children,
}: {
  build: (reason: string) => Promise<void>;
  onError: (message: string) => void;
  children?: ReactNode;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    onError('');
    try {
      await build(reason.trim());
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit}>
      {children}
      <Reason value={reason} onChange={setReason} />
      <button className="primary" disabled={busy}>
        {busy ? 'Working it out…' : 'Preview →'}
      </button>
      <p className="fine">Nothing is saved yet. You see what it does first.</p>
    </form>
  );
}

const sideOf = (label: string, outcome?: string) =>
  outcome ? `${label.replace(/^NO: /, '')} · ${outcome.toUpperCase()}` : label;

/** The instruments an entry can be moved to: known ones of its kind, and the other side of its contract. */
function choices(own: Named, known: Named[]) {
  const found = new Map([[own.instrument.id, own]]);
  const { id, outcome, kind, legs } = own.instrument;
  if (!legs?.length && outcome && id.endsWith(':' + outcome)) {
    const other = outcome === 'yes' ? 'no' : 'yes';
    const instrument = {
      ...own.instrument,
      id: id.slice(0, -outcome.length) + other,
      outcome: other,
    };
    found.set(instrument.id, { instrument, label: own.label });
  }
  for (const k of known)
    if (k.instrument.kind === kind && !found.has(k.instrument.id)) found.set(k.instrument.id, k);
  return found;
}

const localTime = (iso: string) => {
  const at = new Date(iso);
  return new Date(at.getTime() - at.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};

function EditTrade({
  entry,
  propose,
  onError,
}: {
  entry: AdminEntry;
  propose: Propose;
  onError: (message: string) => void;
}) {
  const was = entry.data;
  const { kind } = was.instrument;
  const { data: known } = useAdmin<{ instruments: Named[] }>('instruments');
  const options = choices(
    { instrument: was.instrument, label: entry.label! },
    known?.instruments ?? [],
  );
  const [form, setForm] = useState({
    instrumentId: was.instrument.id as string,
    side: Number(was.quantity) < 0 ? 'sell' : 'buy',
    quantity: String(was.quantity).replace('-', ''),
    price: was.price as string,
    fee: was.fee as string,
    platform: was.platform as string,
    executedAt: localTime(was.executedAt),
    note: was.note as string,
    leverage: (was.leverage ?? '1') as string,
    margin: (was.margin ?? '') as string,
  });
  const field = (name: keyof typeof form) => ({
    value: form[name],
    onChange: (e: { target: { value: string } }) => setForm({ ...form, [name]: e.target.value }),
  });
  async function build(reason: string) {
    const { instrument: chosen, label } = options.get(form.instrumentId)!;
    const quantity = parseAmount(form.quantity, 'quantity');
    const nextPrice = parsePrice(form.price, kind);
    const moved = form.instrumentId !== was.instrument.id;
    let instrument = chosen;
    // Editing the entry price of a whole-number-line buy updates stakeBack and lets the server derive the new ID.
    if (instrument.legs?.length === 1 && instrument.legs[0].tie && form.side === 'buy') {
      const { id: _id, providerId: _pid, ...rest } = instrument;
      instrument = { ...rest, stakeBack: nextPrice };
    }
    const { margin: _, bet: oldBet, ...kept } = was;
    const data = {
      ...(kind === 'perp' ? kept : moved ? kept : { ...kept, ...(oldBet ? { bet: oldBet } : {}) }),
      instrument,
      quantity: (form.side === 'sell' ? quantity.neg() : quantity).toFixed(),
      price: nextPrice,
      fee: parseAmount(form.fee || '0', 'fee').toFixed(),
      platform: form.platform.trim(),
      // The field drops the seconds, so an untouched time stays exactly as it was.
      executedAt:
        form.executedAt === localTime(was.executedAt)
          ? was.executedAt
          : new Date(form.executedAt).toISOString(),
      note: form.note,
      ...(kind === 'perp'
        ? {
            leverage: parseAmount(form.leverage, 'leverage').toFixed(),
            ...(form.margin.trim() ? { margin: parseAmount(form.margin, 'margin').toFixed() } : {}),
          }
        : {}),
    };
    await propose(
      { action: 'edit', entryId: entry.id, data, reason },
      {
        was: entryText(was, entry.label!),
        now: entryText(data, sideOf(label, instrument.outcome)),
      },
    );
  }
  return (
    <ReasonedForm build={build} onError={onError}>
      <label>
        Instrument
        <select {...field('instrumentId')}>
          {[...options.values()].map(({ instrument, label }) => (
            <option key={instrument.id} value={instrument.id}>
              {sideOf(label, instrument.outcome)}
            </option>
          ))}
        </select>
      </label>
      <div className="form-grid">
        <label>
          Side
          <select {...field('side')}>
            <option value="buy">Buy</option>
            <option value="sell">Sell / short</option>
          </select>
        </label>
        <label>
          Quantity
          <input required inputMode="decimal" {...field('quantity')} />
        </label>
        <label>
          {kind === 'prediction' ? 'Price (64 or 0.64 = 64¢)' : 'Price per unit (USD)'}
          <input required inputMode="decimal" {...field('price')} />
        </label>
        <label>
          Fee (USD)
          <input inputMode="decimal" {...field('fee')} />
        </label>
        {kind === 'perp' && (
          <>
            <label>
              Entry leverage
              <input required inputMode="decimal" {...field('leverage')} />
            </label>
            <label>
              Margin (USD, optional)
              <input inputMode="decimal" {...field('margin')} />
            </label>
          </>
        )}
        <label>
          Platform
          <input required maxLength={80} {...field('platform')} />
        </label>
        <label>
          Execution time
          <input type="datetime-local" required {...field('executedAt')} />
        </label>
      </div>
      <label>
        Notes
        <textarea maxLength={1000} {...field('note')} />
      </label>
      <p className="fine left">
        The entry keeps its place in the order of trades, whatever its time says.
      </p>
    </ReasonedForm>
  );
}

function EditCash({
  entry,
  propose,
  onError,
}: {
  entry: AdminEntry;
  propose: Propose;
  onError: (message: string) => void;
}) {
  const was = entry.data;
  const funding = was.type === 'funding';
  const [amount, setAmount] = useState(was.amount as string);
  const [note, setNote] = useState(was.note as string);
  async function build(reason: string) {
    const negative = funding && /^\s*-/.test(amount);
    const value = parseAmount(negative ? amount.replace('-', '') : amount);
    const data = { ...was, amount: (negative ? value.neg() : value).toFixed(), note };
    await propose(
      { action: 'edit', entryId: entry.id, data, reason },
      { was: entryText(was), now: entryText(data) },
    );
  }
  return (
    <ReasonedForm build={build} onError={onError}>
      <label>
        {funding ? 'Funding (USD: negative paid, positive received)' : 'Amount (USD)'}
        <input
          required
          inputMode={funding ? 'text' : 'decimal'}
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </label>
      <label>
        Notes
        <textarea
          required={funding}
          minLength={funding ? 3 : undefined}
          maxLength={1000}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
    </ReasonedForm>
  );
}

const gain = (s: Standing) =>
  s.profit === null ? (
    'Unknown'
  ) : (
    <span className={gainClass(Number(s.profit))}>{signedUsd(Number(s.profit))}</span>
  );
const rank = (s: Standing) => (s.rank === null ? '—' : `#${s.rank}`);

type Draft = {
  change: Change;
  lines: { was?: string; now?: string };
  effect: Effect;
  requestId: string;
};

function Preview({
  draft: { change, lines, effect },
  player,
  busy,
  onSave,
  onBack,
}: {
  draft: Draft;
  player: string;
  busy: boolean;
  onSave: (override: boolean) => void;
  onBack: () => void;
}) {
  const [override, setOverride] = useState(false);
  const { before, after, leverage, warnings } = effect;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSave(override);
      }}
    >
      <div className="change-lines">
        {lines.was && <p>{lines.now ? <s>{lines.was}</s> : lines.was}</p>}
        {lines.now && <p>{lines.now}</p>}
        <small>{change.reason}</small>
      </div>
      <table className="before-after">
        <thead>
          <tr>
            <th>{player}</th>
            <th>Now</th>
            <th>After</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th>Value</th>
            <td>{money(before.value)}</td>
            <td>{money(after.value)}</td>
          </tr>
          <tr>
            <th>Gain</th>
            <td>{gain(before)}</td>
            <td>{gain(after)}</td>
          </tr>
          <tr>
            <th>Rank</th>
            <td>{rank(before)}</td>
            <td>{rank(after)}</td>
          </tr>
        </tbody>
      </table>
      {!!warnings.length && (
        <ul className="warnings">
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      {leverage && (
        <div className="notice error form-notice leverage">
          <p>{leverage}</p>
          <label className="check">
            <input
              type="checkbox"
              checked={override}
              onChange={(e) => setOverride(e.target.checked)}
            />
            Record it anyway. The log will say so.
          </label>
        </div>
      )}
      <button className="primary" autoFocus disabled={busy || (!!leverage && !override)}>
        {busy
          ? 'Saving…'
          : change.action === 'delete'
            ? 'Remove this entry'
            : change.action === 'edit'
              ? 'Save the correction'
              : 'Add this entry'}
      </button>
      <button type="button" className="secondary back" disabled={busy} onClick={onBack}>
        ← Back
      </button>
    </form>
  );
}

const titles = {
  create: 'Add an entry',
  edit: 'Edit this entry',
  delete: 'Remove this entry',
};
const saved = {
  create: 'Entry added.',
  edit: 'Entry corrected.',
  delete: 'Entry removed.',
};

/** Add, edit or remove one ledger entry: fill in, look at what it does, confirm. */
export function CorrectionDialog({
  target,
  pond,
  onClose,
  onSaved,
}: {
  target: Target;
  pond: Pond;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const entry = target.action === 'create' ? null : target.entry;

  const propose: Propose = async (change, lines) => {
    setError('');
    const effect: Effect = await api('admin/entries/preview', change);
    // One ID per confirmed preview, so sending it twice cannot record it twice.
    setDraft({ change, lines, effect, requestId: crypto.randomUUID() });
  };
  async function save(override: boolean) {
    const { change, effect, requestId } = draft!;
    setBusy(true);
    setError('');
    try {
      await api('admin/entries', {
        requestId,
        version: effect.version,
        change: override ? { ...change, overrideLeverage: true } : change,
      });
      onSaved(`${saved[target.action]} The chart is redrawn within a minute.`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  const player =
    entry?.name ?? pond.portfolios.find((p) => p.id === draft?.change.userId)?.name ?? 'Player';
  const form = { propose, onError: setError };

  return (
    <Modal labelledBy="correction-title">
      <div className="section-title">
        <h2 id="correction-title">{draft ? 'Check it first' : titles[target.action]}</h2>
        <button className="quiet" onClick={onClose} aria-label="Close correction">
          ✕
        </button>
      </div>
      {/* Stays mounted, so going back keeps what was typed. */}
      <div hidden={!!draft}>
        {entry && (
          <div className="change-lines">
            <b>{entry.name}</b>
            <p>{entryText(entry.data, entry.label ?? undefined)}</p>
          </div>
        )}
        {target.action === 'create' ? (
          <AddForm pond={pond} userId={target.userId} {...form} />
        ) : target.action === 'delete' ? (
          <ReasonedForm
            onError={setError}
            build={(reason) =>
              propose(
                { action: 'delete', entryId: entry!.id, reason },
                { was: entryText(entry!.data, entry!.label ?? undefined) },
              )
            }
          />
        ) : entry!.data.type === 'trade' ? (
          <EditTrade entry={entry!} {...form} />
        ) : (
          <EditCash entry={entry!} {...form} />
        )}
      </div>
      {draft && (
        <Preview
          key={draft.requestId}
          draft={draft}
          player={player}
          busy={busy}
          onSave={(override) => void save(override)}
          onBack={() => {
            setError('');
            setDraft(null);
          }}
        />
      )}
      {error && (
        <p className="notice error entry-error" role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}
