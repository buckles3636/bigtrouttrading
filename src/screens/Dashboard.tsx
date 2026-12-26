import { byProfit, PlayerCard } from '../components/PlayerCard';
import type { Holding } from '../components/entry/shared';
import { ChartKey } from '../components/ValueChart';
import { sandboxBuild } from '../client';
import { money } from '../format';
import { closingTicker } from '../schedule';
import { settings } from '../settings';
import type { Pond, Portfolio } from '../types';
import { EmailReminder } from './Account';
import { Positions } from './Positions';
import { ReviewDesk } from './ReviewDesk';
import { Tape } from './Tape';

export type Tab = 'pond' | 'portfolio' | 'tape' | 'review';

type DashboardProps = {
  view: Pond;
  /** Set only for a signed-in player. */
  pond: Pond | null;
  tab: Tab;
  onTab: (tab: Tab) => void;
  onPublish: () => void;
  onOpenAccount: () => void;
  onClosePosition: (holding: Holding) => void;
  onOpenTicker: () => void;
  onDeleteTrade: (tradeId: string) => void;
  deleting: boolean;
  onMarkSaved: (message: string) => Promise<void>;
  onError: (message: string) => void;
};

function tabsFor(pond: Pond | null): [Tab, string][] {
  if (!pond)
    return [
      ['pond', 'The pond'],
      ['tape', 'Big Trout Tape'],
    ];
  return [
    ['pond', 'The pond'],
    ['portfolio', 'My positions'],
    ['tape', 'Big Trout Tape'],
    ...(pond.me.role === 'admin' ? [['review', 'Review desk'] as [Tab, string]] : []),
  ];
}

function Summary({ me }: { me: Portfolio | undefined }) {
  return (
    <div className="summary">
      <div className="panel">
        <span>YOUR PORTFOLIO</span>
        <b>{money(me?.equity ?? null)}</b>
      </div>
      <div className="panel">
        <span>PROFIT</span>
        <b className={Number(me?.profit || 0) < 0 ? 'negative' : 'positive'}>
          {money(me?.profit ?? null)}
        </b>
      </div>
      <div className="panel">
        <span>TOTAL CONTRIBUTED</span>
        <b>{money(me?.capital || 0)}</b>
      </div>
      <div className="panel">
        <span>YOUR CASH (UNINVESTED)</span>
        <b>{money(me?.uncommittedCash ?? me?.cash ?? 0)}</b>
      </div>
    </div>
  );
}

export function Dashboard(props: DashboardProps) {
  const { view, pond, tab } = props;
  const { stake, rebuyBelow } = settings;
  const me = pond?.portfolios.find((p) => p.id === pond.me.id);
  const nameOf = (id: string) => view.portfolios.find((p) => p.id === id)?.name || 'Participant';
  return (
    <main>
      <div className="ticker">
        <span>
          <i /> POND FEED
        </span>
        <span>{view.portfolios.length} PARTICIPANTS</span>
        <span>STARTING CAPITAL ${stake}</span>
        <span>REBUY LINE ${rebuyBelow}</span>
        <span>{sandboxBuild ? 'SANDBOX · ALWAYS OPEN' : closingTicker()}</span>
      </div>
      <section className="dashboard-head">
        <div>
          <div className="eyebrow">
            {pond ? `WELCOME BACK, ${pond.me.name.toUpperCase()}` : 'LIVE STANDINGS · VIEW ONLY'}
          </div>
          <h1>
            THE <span>POND.</span>
          </h1>
          <p className="muted">Every position. Every move. Everybody watching.</p>
        </div>
        {pond ? (
          <button className="primary" onClick={props.onPublish}>
            + Publish a trade
          </button>
        ) : (
          <a
            className="primary"
            href="#"
            onClick={(e) => {
              e.preventDefault();
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
          >
            Sign in to trade ↑
          </a>
        )}
      </section>
      {pond && settings.mail && <EmailReminder me={pond.me} onOpen={props.onOpenAccount} />}
      {pond && <Summary me={me} />}
      <p className="scoring-note">
        A rebuy happens once, at the moment total competition value (including retained withdrawals)
        drops below ${rebuyBelow}: cash is added to bring it back to ${stake} and counted as money
        put in. Gained/Lost is value minus everything put in, rebuys included. Rebuys are assumed
        deposited; settle up at the end.
      </p>
      <p className="scoring-note">
        ◈ Disclosure review and missing or stale prices can change the order.
      </p>
      <button id="open-ticker" className="secondary ticker-launch" onClick={props.onOpenTicker}>
        ⛶ Fullscreen ticker · All players
      </button>
      <nav className="tabs">
        {tabsFor(pond).map(([id, title]) => (
          <button key={id} className={tab === id ? 'active' : ''} onClick={() => props.onTab(id)}>
            {title}
          </button>
        ))}
        <span>
          {sandboxBuild ? 'Updates every ~15 seconds' : 'Refreshes every 15s · Prices every ~60s'}
        </span>
      </nav>
      {tab === 'pond' && (
        <>
          <ChartKey />
          <div className="portfolio-grid">
            {byProfit(view.portfolios).map((p, i) => (
              <PlayerCard key={p.id} player={p} rank={i + 1} you={p.id === pond?.me.id} />
            ))}
          </div>
        </>
      )}
      {pond && tab === 'portfolio' && (
        <Positions me={me} onRecord={props.onPublish} onClosePosition={props.onClosePosition} />
      )}
      {tab === 'review' && pond?.me.role === 'admin' && (
        <ReviewDesk pond={pond} onSaved={props.onMarkSaved} onError={props.onError} />
      )}
      {tab === 'tape' && (
        <Tape
          view={view}
          myId={pond?.me.id}
          nameOf={nameOf}
          busy={props.deleting}
          onDelete={props.onDeleteTrade}
        />
      )}
    </main>
  );
}
