import { useState } from 'react';
import { api } from '../../client';
import { Modal } from '../../components/Modal';
import { gainClass, money, signedUsd, when } from '../../format';
import { useAdmin, type Player } from './data';
import { Listing } from './Listing';

function ResetLinkDialog({ player, onClose }: { player: Player; onClose: () => void }) {
  const [made, setMade] = useState<{ link: string; minutes: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  async function make() {
    setBusy(true);
    setError('');
    try {
      setMade(await api('admin/reset-link', { userId: player.id }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal labelledBy="reset-link-title">
      <div className="section-title">
        <h2 id="reset-link-title">Reset link for {player.name}</h2>
        <button className="quiet" onClick={onClose} aria-label="Close reset link">
          ✕
        </button>
      </div>
      {made ? (
        <>
          <p className="muted">
            Send this to {player.name} yourself. It works once, for {made.minutes} minutes, and is
            not shown again.
          </p>
          <input
            readOnly
            className="one-time-link"
            aria-label="One-time reset link"
            value={made.link}
            onFocus={(e) => e.target.select()}
          />
          <button
            className="primary"
            onClick={() =>
              navigator.clipboard.writeText(made.link).then(
                () => setCopied(true),
                () => setError('Could not copy. Select the link and copy it yourself.'),
              )
            }
          >
            {copied ? 'Copied ✓' : 'Copy link'}
          </button>
        </>
      ) : (
        <>
          <p className="muted">
            Whoever opens the link can choose a new password for this account. Only hand it to{' '}
            {player.name}. Making one is written to the log.
          </p>
          <button className="primary" disabled={busy} onClick={() => void make()}>
            {busy ? 'One moment…' : 'Make a one-time link'}
          </button>
        </>
      )}
      {error && (
        <p className="notice error entry-error" role="alert">
          {error}
        </p>
      )}
    </Modal>
  );
}

const emailState = (p: Player) =>
  !p.email ? (
    <span className="tag">No email</span>
  ) : (
    <>
      {p.email}{' '}
      <span className={`tag ${p.emailVerified ? 'good' : 'warn'}`}>
        {p.emailVerified ? 'Confirmed' : 'Not confirmed'}
      </span>
    </>
  );

export function Players() {
  const list = useAdmin<{ players: Player[] }>('players');
  const [resetting, setResetting] = useState<Player | null>(null);
  return (
    <section className="panel">
      <div className="section-title">
        <h2>Players</h2>
      </div>
      <Listing list={list}>
        <ul className="admin-list">
          {list.data?.players.map((p) => (
            <li className="admin-row player-row" key={p.id}>
              <div>
                <a className="profile-link" href={`#player/${p.id}`}>
                  <b>{p.name}</b>
                </a>
                <small className="player-email">{emailState(p)}</small>
              </div>
              <div>
                <b>{money(p.value)}</b>
                <small className={p.profit === null ? 'muted' : gainClass(Number(p.profit))}>
                  {p.profit === null ? 'Gain unknown' : signedUsd(Number(p.profit))}
                  {p.rebuys > 0 && ` · ${p.rebuys} ${p.rebuys === 1 ? 'rebuy' : 'rebuys'}`}
                </small>
              </div>
              <div>
                <small>Last trade</small>
                {p.lastTrade ? when(p.lastTrade) : 'None yet'}
              </div>
              <div className="row-actions">
                <button className="secondary" onClick={() => setResetting(p)}>
                  Reset link
                </button>
              </div>
            </li>
          ))}
        </ul>
      </Listing>
      {resetting && <ResetLinkDialog player={resetting} onClose={() => setResetting(null)} />}
    </section>
  );
}
