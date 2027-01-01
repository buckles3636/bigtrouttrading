import { useEffect, useState } from 'react';
import { api, base, sandboxBuild } from './client';
import { EndBanner } from './components/EndBanner';
import { byProfit } from './components/PlayerCard';
import { ClosePosition } from './components/entry/ClosePosition';
import type { Holding } from './components/entry/shared';
import { TradeEntry } from './components/entry/TradeEntry';
import { Trout } from './components/Trout';
import { startYear } from './schedule';
import { settings } from './settings';
import { AccountDialog } from './screens/Account';
import { Admin } from './screens/admin/Admin';
import { Dashboard, type Tab } from './screens/Dashboard';
import { PlayerDirectory } from './screens/PlayerDirectory';
import { PlayerProfile } from './screens/PlayerProfile';
import { ResetPassword, VerifyEmail } from './screens/LinkPages';
import { ConsentDialog, RulesDialog } from './screens/Rules';
import { TickerBoard } from './screens/TickerBoard';
import { Welcome } from './screens/Welcome';
import type { Rules } from './types';
import { usePond } from './usePond';
import { usePublicBoard } from './usePublicBoard';
import { useRoute } from './useRoute';

const DELETE_PROMPT =
  'Why was this trade entered incorrectly? The original and your reason stay visible on the tape. Later trades remain recorded; deleting a buy may leave a short position.';

export function App() {
  const { pond, publicPond, loading, refresh, signOut, ...pondState } = usePond();
  const { route, replaceRoute, tickerOpen, openTicker, closeTicker } = useRoute();
  const view = pond ?? publicPond;
  const publicBoard = usePublicBoard(tickerOpen || route === '#players', !!view);
  const [rules, setRules] = useState<Rules | null>(null);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<Tab>('pond');
  const [rulesOpen, setRulesOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [showEntry, setShowEntry] = useState(false);
  const [shortPassword, setShortPassword] = useState(false);
  const [closing, setClosing] = useState<Holding | null>(null);
  const me = pond?.portfolios.find((p) => p.id === pond.me.id);

  const loadRules = () => {
    api('rules')
      .then(setRules)
      .catch((e) => setError(e.message));
  };
  useEffect(loadRules, []);
  // Fetch the text again: it is what changed.
  useEffect(() => {
    if (pond?.needsRulesAcceptance) loadRules();
  }, [pond?.needsRulesAcceptance]);

  /** Runs a write, showing any failure in the banner. */
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function saved(message: string) {
    setSuccess(message);
    await refresh(true);
  }
  async function entrySaved() {
    setShowEntry(false);
    setClosing(null);
    await saved('Published to the Big Trout Tape.');
  }
  const acceptRules = (version: string) =>
    run(async () => {
      await api('accept-rules', { acceptedRules: true, rulesVersion: version });
      await refresh(true);
    });
  function deleteTrade(id: string) {
    const reason = window.prompt(DELETE_PROMPT);
    if (!reason?.trim()) return;
    void run(async () => {
      await api('void-trade', { id, reason: reason.trim() });
      await saved('Trade removed from your portfolio. Correction recorded on the tape.');
    });
  }
  function dismissError() {
    setError('');
    pondState.clearError();
  }
  /** The platform of the latest trade in this instrument, to fill in when closing it. */
  const lastPlatform = (instrumentId: string): string =>
    (
      pond?.tape.find(
        (e) =>
          e.userId === pond.me.id &&
          !e.voidedAt &&
          e.data.type === 'trade' &&
          e.data.instrument.id === instrumentId,
      )?.data.platform ?? ''
    ).trim();

  if (tickerOpen) {
    if (view)
      return (
        <TickerBoard
          players={byProfit(view.portfolios)}
          serverTime={view.serverTime}
          error={pondState.error}
          onClose={closeTicker}
        />
      );
    return publicBoard.board ? (
      <TickerBoard
        players={publicBoard.board.portfolios}
        serverTime={publicBoard.board.serverTime}
        error={publicBoard.error}
        onClose={closeTicker}
      />
    ) : (
      <section className="ticker-screen">
        <h1>THE WHOLE POND</h1>
        <p role="status">{publicBoard.error || 'Loading the live graphs…'}</p>
        <button className="secondary" onClick={closeTicker}>
          Back to homepage
        </button>
      </section>
    );
  }

  const dashboard = view && (
    <Dashboard
      view={view}
      pond={pond}
      tab={tab}
      onTab={setTab}
      onPublish={() => setShowEntry(true)}
      onOpenAccount={() => setAccountOpen(true)}
      onClosePosition={setClosing}
      onOpenTicker={openTicker}
      onDeleteTrade={deleteTrade}
      deleting={busy}
    />
  );

  function content() {
    if (route.startsWith('#reset/'))
      return (
        <ResetPassword
          token={route.slice(7)}
          reason={shortPassword ? 'Your password is too short for the current rules.' : undefined}
          onDone={(message) => {
            setSuccess(message);
            setShortPassword(false);
            replaceRoute('');
            void refresh(true);
          }}
        />
      );
    if (route.startsWith('#verify/'))
      return (
        <VerifyEmail
          token={route.slice(8)}
          onDone={() => {
            replaceRoute('');
            void refresh(true);
          }}
        />
      );
    if (route.startsWith('#player/'))
      return <PlayerProfile key={route} id={route.slice(8)} api={api} />;
    if (route === '#players')
      return (
        <PlayerDirectory
          players={view?.portfolios || publicBoard.board?.portfolios || []}
          loading={!view && !publicBoard.board}
          error={publicBoard.error}
        />
      );
    if (route === '#admin' && pond?.me.role === 'admin')
      return <Admin pond={pond} onSaved={saved} onError={setError} />;
    if (pond) return dashboard;
    return (
      <>
        <Welcome
          rules={rules}
          loading={loading}
          onWatch={openTicker}
          onSignedIn={() => {
            setSuccess('');
            return refresh(true);
          }}
          onError={setError}
          onReset={(token) => {
            setShortPassword(true);
            replaceRoute('#reset/' + token);
          }}
        />
        {publicPond && dashboard}
      </>
    );
  }

  return (
    <div className="app">
      {sandboxBuild && (
        <div className="sandbox-banner">
          <b>PUBLIC SANDBOX</b> · Simulated money. Trading is open now. All sandbox participants can
          see your test trades.
        </div>
      )}
      {!sandboxBuild && <EndBanner />}
      <header>
        <a className="brand" href={base}>
          <Trout />
          <span>
            BIG TROUT<small>TRADING COMPETITION</small>
          </span>
        </a>
        <div className="header-right">
          <span className="pill">
            <i /> $TROUT
          </span>
          <button className="quiet" onClick={() => setRulesOpen(true)}>
            The rules ↗
          </button>
          {pond && settings.mail && (
            <button className="quiet" onClick={() => setAccountOpen(true)}>
              Account
            </button>
          )}
          {pond && (
            <button
              className="quiet"
              onClick={() => signOut().catch((e) => setError((e as Error).message))}
            >
              Sign out
            </button>
          )}
        </div>
      </header>
      {(error || pondState.error) && (
        <div className="notice error" role="alert">
          {error || pondState.error}
          <button
            onClick={() => {
              dismissError();
              void refresh(true);
              loadRules();
            }}
          >
            Retry
          </button>
          <button onClick={dismissError} aria-label="Dismiss error">
            ×
          </button>
        </div>
      )}
      {success && (
        <div className="notice" role="status">
          {success}
          <button onClick={() => setSuccess('')} aria-label="Dismiss message">
            ×
          </button>
        </div>
      )}
      {content()}
      <footer>
        <span>BIG TROUT TRADING © {startYear()}</span>
        <span>THE POND CLOSES. THE BIGGEST TROUT EATS.</span>
      </footer>
      {pond?.needsRulesAcceptance && rules && (
        <ConsentDialog rules={rules} busy={busy} onAccept={acceptRules} />
      )}
      {pond && accountOpen && (
        <AccountDialog
          me={pond.me}
          onChanged={() => refresh(true)}
          onClose={() => setAccountOpen(false)}
        />
      )}
      {rulesOpen && <RulesDialog rules={rules} onClose={() => setRulesOpen(false)} />}
      {pond && showEntry && (
        <TradeEntry
          api={api}
          base={base}
          alpaca={pond.alpacaConfigured}
          screenshotEnabled={!!pond.screenshotEnabled}
          holdings={me?.holdings ?? []}
          marginLimit={me?.prizeValue ?? null}
          onClose={() => setShowEntry(false)}
          onSaved={entrySaved}
        />
      )}
      {pond && closing && (
        <ClosePosition
          api={api}
          base={base}
          holding={closing}
          platform={lastPlatform(closing.instrument.id)}
          onClose={() => setClosing(null)}
          onSaved={entrySaved}
        />
      )}
    </div>
  );
}
