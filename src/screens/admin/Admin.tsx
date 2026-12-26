import { useEffect, useState } from 'react';
import type { Pond } from '../../types';
import { Log } from './Log';
import { Mail } from './Mail';
import { Players } from './Players';
import { Prices } from './Prices';
import { Trades } from './Trades';

const tabs = [
  ['trades', 'Trades'],
  ['players', 'Players'],
  ['prices', 'Prices'],
  ['log', 'Log'],
  ['mail', 'Mail'],
] as const;

/** The administrator's page, at #admin. The server checks the role again on every request. */
export function Admin({
  pond,
  onSaved,
  onError,
}: {
  pond: Pond;
  onSaved: (message: string) => Promise<void>;
  onError: (message: string) => void;
}) {
  const [tab, setTab] = useState<(typeof tabs)[number][0]>('trades');
  // Often opened from far down the pond.
  useEffect(() => {
    scrollTo(0, 0);
  }, []);
  return (
    <main className="admin">
      <a className="profile-link" href="#">
        ← The pond
      </a>
      <div className="eyebrow">ADMINISTRATOR</div>
      <h1>
        POND <span>KEEPER.</span>
      </h1>
      <nav className="tabs">
        {tabs.map(([id, title]) => (
          <button key={id} className={tab === id ? 'active' : ''} onClick={() => setTab(id)}>
            {title}
          </button>
        ))}
      </nav>
      {tab === 'trades' && <Trades pond={pond} onSaved={(message) => void onSaved(message)} />}
      {tab === 'players' && <Players />}
      {tab === 'prices' && <Prices pond={pond} onSaved={onSaved} onError={onError} />}
      {tab === 'log' && <Log />}
      {tab === 'mail' && <Mail />}
    </main>
  );
}
