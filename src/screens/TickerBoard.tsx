import { useLayoutEffect, useRef, useState } from 'react';
import { byProfit, CardFacts, CardHead, type CardPlayer } from '../components/PlayerCard';
import { ChartKey, ValueChart } from '../components/ValueChart';
import { tickerRows } from '../chart-math';
import { sandboxBuild } from '../client';
import { timeOfDay } from '../format';
export function TickerBoard({
  players,
  serverTime,
  error,
  onClose,
}: {
  players: CardPlayer[];
  serverTime: string;
  error: string;
  onClose: () => void;
}) {
  const board = useRef<HTMLDivElement>(null),
    exit = useRef<HTMLButtonElement>(null);
  const [area, setArea] = useState({ w: 1280, h: 600 });
  // Phones: one player per screen in a swipeable, snap-scrolling carousel instead of a shrunken grid.
  const [mobile, setMobile] = useState(() => window.matchMedia('(max-width: 700px)').matches),
    [current, setCurrent] = useState(0);
  useLayoutEffect(() => {
    const q = window.matchMedia('(max-width: 700px)');
    const change = () => setMobile(q.matches);
    q.addEventListener('change', change);
    return () => q.removeEventListener('change', change);
  }, []);
  const go = (i: number) => {
    const el = board.current;
    if (!el) return;
    const n = Math.max(0, Math.min(players.length - 1, i));
    el.scrollTo({ left: n * el.clientWidth, behavior: 'smooth' });
  };
  const onScroll = () => {
    const el = board.current;
    if (el && el.clientWidth) setCurrent(Math.round(el.scrollLeft / el.clientWidth));
  };
  useLayoutEffect(() => {
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    exit.current?.focus();
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', escape);
    return () => {
      document.body.style.overflow = previous;
      document.removeEventListener('keydown', escape);
    };
  }, [onClose]);
  useLayoutEffect(() => {
    const el = board.current;
    if (!el) return;
    const measure = () => setArea({ w: el.clientWidth, h: el.clientHeight }),
      observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [mobile]);
  const cards = byProfit(players).map((p, i) => (
    <a
      className="ticker-player"
      key={p.id}
      href={`#player/${p.id}`}
      aria-label={`View all trades by ${p.name}`}
    >
      <CardHead player={p} rank={i + 1} />
      <div className="ticker-player-chart">
        <ValueChart size="compact" history={p.history ?? []} name={p.name} />
      </div>
      <CardFacts player={p} />
    </a>
  ));
  let next = 0;
  return (
    <section className="ticker-screen" aria-label="Fullscreen ticker display">
      <div className="ticker-screen-head">
        <h1>THE WHOLE POND</h1>
        <p>
          {sandboxBuild ? 'Sandbox · ' : ''}
          {players.length} {players.length === 1 ? 'player' : 'players'} ·{' '}
          {error ? 'Update failed, showing last received data' : `Updated ${timeOfDay(serverTime)}`}
        </p>
        <button ref={exit} className="secondary" onClick={onClose}>
          Exit ticker ✕
        </button>
      </div>
      {mobile && players.length > 1 && (
        <div className="ticker-carousel-nav">
          <button
            className="secondary"
            onClick={() => go(current - 1)}
            disabled={current <= 0}
            aria-label="Previous player"
          >
            ←
          </button>
          <span aria-live="polite">
            {Math.min(current + 1, players.length)} / {players.length} · swipe for more
          </span>
          <button
            className="secondary"
            onClick={() => go(current + 1)}
            disabled={current >= players.length - 1}
            aria-label="Next player"
          >
            →
          </button>
        </div>
      )}
      <div
        className={mobile ? 'ticker-carousel' : 'ticker-board'}
        ref={board}
        onScroll={mobile ? onScroll : undefined}
      >
        {!players.length && <p>No players have joined yet.</p>}
        {mobile
          ? cards
          : tickerRows(players.length, area.w, area.h).map((n, i) => (
              <div className="ticker-row" key={i}>
                {cards.slice(next, (next += n))}
              </div>
            ))}
      </div>
      <div className="ticker-screen-foot">
        <ChartKey />
        <span>Click a player to view their trades · Provisional valuations · Esc to return</span>
      </div>
    </section>
  );
}
