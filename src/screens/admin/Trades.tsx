import { useEffect, useState } from 'react';
import { dateTime, when } from '../../format';
import { entryText } from '../../entry-text';
import type { Pond } from '../../types';
import { CorrectionDialog, type Target } from './CorrectionDialog';
import { useAdmin, type AdminEntry } from './data';
import { Listing } from './Listing';

type Entries = { entries: AdminEntry[]; total: number; next: string | null };

function EntryRow({ e, onPick }: { e: AdminEntry; onPick: (target: Target) => void }) {
  const { data } = e;
  return (
    <li className={`admin-row entry-row ${e.voidedAt ? 'removed' : ''}`}>
      <div>
        <a className="profile-link" href={`#player/${e.userId}`}>
          <b>{e.name}</b>
        </a>
        <p>{entryText(data, e.label ?? undefined)}</p>
        <small>
          {data.type === 'trade'
            ? `Executed ${dateTime(data.executedAt)} · ${data.platform}${Number(data.fee) ? ` · Fee $${data.fee}` : ''}`
            : when(e.publishedAt)}
        </small>
        {data.note && <small className="note">{data.note}</small>}
        {e.byAdmin && !e.voidedAt && (
          <small>
            <span className="tag">{e.replaces ? 'Edited' : 'Added by admin'}</span>{' '}
            {e.createdReason}
          </small>
        )}
        {e.voidedAt && (
          <small>
            <span className="tag warn">
              {e.replacedBy
                ? 'Replaced'
                : e.voidedByAdmin
                  ? 'Removed by admin'
                  : 'Removed by player'}
            </span>{' '}
            {e.voidReason} · {when(e.voidedAt)}
          </small>
        )}
      </div>
      {!e.voidedAt && data.type !== 'initial' && (
        <div className="row-actions">
          <button className="secondary" onClick={() => onPick({ action: 'edit', entry: e })}>
            Edit
          </button>
          <button className="secondary" onClick={() => onPick({ action: 'delete', entry: e })}>
            Remove
          </button>
        </div>
      )}
    </li>
  );
}

/** Every ledger entry of every player, and the way in to each correction. */
export function Trades({ pond, onSaved }: { pond: Pond; onSaved: (message: string) => void }) {
  const [player, setPlayer] = useState('');
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [removed, setRemoved] = useState(false);
  const [target, setTarget] = useState<Target | null>(null);
  useEffect(() => {
    const wait = setTimeout(() => setQuery(text.trim()), 300);
    return () => clearTimeout(wait);
  }, [text]);
  const filter = new URLSearchParams({ q: query, removed: removed ? '1' : '0' });
  if (player) filter.set('player', player);
  const list = useAdmin<Entries>(`entries?${filter}`, (shown, page) => ({
    ...page,
    entries: [...shown.entries, ...page.entries],
  }));
  const { data } = list;

  return (
    <section className="panel">
      <div className="section-title">
        <h2>Trades and cash</h2>
        <button
          className="primary"
          onClick={() => setTarget({ action: 'create', userId: player || undefined })}
        >
          + Add an entry
        </button>
      </div>
      <div className="admin-filter">
        <label>
          Player
          <select value={player} onChange={(e) => setPlayer(e.target.value)}>
            <option value="">Everyone</option>
            {pond.portfolios.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Search
          <input
            type="search"
            maxLength={100}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Instrument, platform, note, reason"
          />
        </label>
        <label className="check">
          <input type="checkbox" checked={removed} onChange={(e) => setRemoved(e.target.checked)} />
          Show removed
        </label>
      </div>
      <Listing list={list} next={data?.next}>
        <p className="fine" role="status">
          {data?.total === 1 ? '1 entry' : `${data?.total} entries`}, newest first
        </p>
        <ul className="admin-list">
          {data?.entries.map((e) => (
            <EntryRow key={e.id} e={e} onPick={setTarget} />
          ))}
        </ul>
      </Listing>
      {target && (
        <CorrectionDialog
          target={target}
          pond={pond}
          onClose={() => setTarget(null)}
          onSaved={(message) => {
            setTarget(null);
            void list.reload();
            onSaved(message);
          }}
        />
      )}
    </section>
  );
}
