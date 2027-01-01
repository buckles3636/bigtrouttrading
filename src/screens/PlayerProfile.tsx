import { useEffect, useMemo, useRef, useState } from 'react';
import { CorrectionNote, type Correction } from '../components/CorrectionNote';
import { ValueChart } from '../components/ValueChart';
import { summarize, toPoints, type HistoryPoint } from '../chart-math';
import { currency, dateTime, gainClass, preciseMoney, signedUsd, unitPrice, usd } from '../format';
import { settings } from '../settings';
import type { TradeValue, SettlementRow } from '../components/TradeValue';
type Trade = {
  id: string;
  publishedAt: string;
  voidedAt: string | null;
  instrument: {
    label: string;
    kind: string;
    outcome?: string;
    multiplier: string;
    expiry?: string;
    strike?: string;
    optionType?: string;
    legs?: {
      ticker: string;
      outcome: 'yes' | 'no';
      bet?: string;
      follows?: string;
      tie?: { ticker: string; outcome: 'yes' | 'no' };
      tieFollows?: string;
    }[];
    stakeBack?: string;
  };
  quantity: string;
  price: string;
  fee: string;
  platform: string;
  bet?: string;
  executedAt: string;
  leverage?: string;
  margin?: string;
  value?: TradeValue | null;
  correction?: Correction | null;
};
type Position = {
  id: string;
  instrument: Trade['instrument'];
  side: 'long' | 'short';
  status: 'open' | 'closed' | 'settled';
  openedAt: string;
  closedAt: string | null;
  opened: string;
  openTotal: string;
  closed: string;
  closeTotal: string;
  quantity: string;
  currentValue: string | null;
  fees: string;
  realized: string;
  unrealized: string | null;
  opens: number;
  closes: number;
  platforms: string[];
  bets?: string[];
  corrections?: Correction[];
};
type Profile = {
  person: { id: string; name: string };
  trades: Trade[];
  settlements?: SettlementRow[];
  positions?: Position[];
  removed?: Trade[];
  nextCursor: string | null;
};
const qty = (n: string) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 8 });
function PositionCard({ p }: { p: Position }) {
  const short = p.side === 'short',
    unit = p.instrument.kind === 'prediction' ? 'contracts' : 'units';
  const avgOpen = Number(p.opened)
      ? Number(p.openTotal) / Number(p.opened) / Number(p.instrument.multiplier)
      : 0,
    avgClose = Number(p.closed)
      ? Number(p.closeTotal) / Number(p.closed) / Number(p.instrument.multiplier)
      : 0;
  const pnl =
      p.status === 'open' ? Number(p.realized) + Number(p.unrealized ?? 0) : Number(p.realized),
    known = p.status !== 'open' || p.unrealized !== null;
  const badge =
    p.status === 'open'
      ? short
        ? 'SHORT · OPEN'
        : 'OPEN'
      : p.status === 'settled'
        ? 'SETTLED'
        : short
          ? 'COVERED'
          : 'SOLD';
  const closeWord = p.status === 'settled' ? 'Settled by Kalshi' : short ? 'Covered' : 'Sold';
  return (
    <article className={`profile-trade position ${p.status}`}>
      <div className="section-title">
        <h2>{p.instrument.label}</h2>
        <span
          className={p.status === 'open' ? 'positive' : known && pnl < 0 ? 'negative' : 'positive'}
        >
          {badge}
        </span>
      </div>
      <p className="position-dates">
        <span>
          {short ? 'Shorted' : 'Bought'} <b>{dateTime(p.openedAt)}</b>
        </span>
        <span aria-hidden="true">→</span>
        <span>
          {p.closedAt ? (
            <>
              {closeWord} <b>{dateTime(p.closedAt)}</b>
            </>
          ) : (
            <b>Still held</b>
          )}
        </span>
      </p>
      <p>
        <b>{qty(p.opened)}</b> {unit} at avg <b>{unitPrice(String(avgOpen), p.instrument.kind)}</b>
        {p.instrument.outcome && ` · ${p.instrument.outcome.toUpperCase()}`}
        {Number(p.closed) > 0 && (
          <>
            {' '}
            · {p.status === 'settled' ? 'settled' : short ? 'covered' : 'sold'} at avg{' '}
            <b>{unitPrice(String(avgClose), p.instrument.kind)}</b>
          </>
        )}
      </p>
      <p className="trade-value">
        <span>
          {short ? 'Sold short for' : 'Paid'} <b>{currency(p.openTotal)}</b>
        </span>
        {Number(p.closed) > 0 && (
          <span>
            {p.status === 'open'
              ? `${short ? 'Covered' : 'Sold'} ${qty(p.closed)} for`
              : p.status === 'settled'
                ? 'Settled for'
                : short
                  ? 'Covered for'
                  : 'Sold for'}{' '}
            <b>{currency(p.closeTotal)}</b>
          </span>
        )}
        {p.status === 'open' && (
          <span>
            {short ? 'Cost to cover now' : Number(p.closed) > 0 ? 'Rest worth now' : 'Now worth'}{' '}
            <b>{p.currentValue !== null ? currency(p.currentValue) : 'Awaiting price'}</b>
          </span>
        )}
        {known && (
          <em className={pnl > 0 ? 'positive' : pnl < 0 ? 'negative' : 'muted'}>
            {pnl >= 0 ? '+' : '−'}
            {currency(Math.abs(pnl))}
            {p.status === 'open' ? ' so far' : ''}
          </em>
        )}
      </p>
      <p className="muted">
        {p.instrument.kind} · {p.platforms.join(', ')} · Fees {currency(p.fees)}
        {(p.opens > 1 || p.closes > 1) &&
          ` · ${p.opens} ${p.opens === 1 ? 'buy' : 'buys'}, ${p.closes} ${p.closes === 1 ? 'sale' : 'sales'}`}
        {p.instrument.multiplier !== '1' && ` · Contract multiplier ${p.instrument.multiplier}`}
      </p>
      {!!p.bets?.length && !p.instrument.legs?.length && (
        <p className="muted">
          Bet: {p.bets.join(', ')} · follows: {p.instrument.label}
        </p>
      )}
      {!!p.instrument.legs?.length && (
        <p className="muted">
          {p.instrument.legs.length > 1
            ? `Parlay (${p.instrument.legs.length} legs): ${p.instrument.legs
                .map((l) => {
                  const follows = l.follows || (l.outcome === 'no' ? `NO: ${l.ticker}` : l.ticker);
                  return l.bet && l.bet.trim().toLowerCase() !== follows.trim().toLowerCase()
                    ? `Bet: ${l.bet} · follows: ${follows}`
                    : follows;
                })
                .join(' + ')}`
            : `Whole-number line · tie returns stake · tie: ${p.instrument.legs[0].tieFollows || p.instrument.legs[0].tie?.ticker}`}
        </p>
      )}
      {p.instrument.expiry && (
        <p className="muted">
          Expiry {p.instrument.expiry} · {p.instrument.optionType} · Strike {p.instrument.strike}
        </p>
      )}
      {p.corrections?.map((c, i) => (
        <CorrectionNote key={i} correction={c} />
      ))}
    </article>
  );
}
const ranges = [
  ['1d', '24H', 'past 24 hours'],
  ['7d', '7D', 'past 7 days'],
  ['30d', '30D', 'past 30 days'],
  ['all', 'ALL', ''],
] as const;
type Windowed = {
  range: string;
  history: HistoryPoint[];
  since: string | null;
  high: number | null;
  low: number | null;
};
function ProfileChart({
  id,
  name,
  api,
}: {
  id: string;
  name: string;
  api: (path: string) => Promise<any>;
}) {
  const [range, setRange] = useState<(typeof ranges)[number][0]>('all'),
    [data, setData] = useState<Windowed | null>(null),
    [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setError('');
    api(`public-profiles/${encodeURIComponent(id)}/history?range=${range}`)
      .then((d) => {
        if (live) setData(d);
      })
      .catch((e) => {
        if (live) setError((e as Error).message);
      });
    return () => {
      live = false;
    };
  }, [id, range]);
  const sum = useMemo(
      () => data && summarize(toPoints(data.history, Number(settings.stake))),
      [data],
    ),
    period = ranges.find((r) => r[0] === data?.range)?.[2];
  return (
    <section className="panel profile-chart" aria-busy={!error && data?.range !== range}>
      <div className="chart-head">
        <div>
          <div className="eyebrow">PORTFOLIO VALUE</div>
          <p className="chart-value">
            {!sum ? '—' : sum.value === null ? 'Awaiting price' : usd(sum.value)}
          </p>
          {sum?.gain != null && (
            <p className="chart-gain">
              <b className={gainClass(sum.gain)}>{signedUsd(sum.gain)}</b> overall
              {period && (
                <span>
                  <b className={gainClass(sum.windowChange!)}>{signedUsd(sum.windowChange!)}</b> in
                  the {period}
                </span>
              )}
            </p>
          )}
        </div>
        <div className="range-buttons" role="group" aria-label="Time window">
          {ranges.map(([k, l]) => (
            <button
              key={k}
              className={range === k ? 'active' : ''}
              aria-pressed={range === k}
              onClick={() => setRange(k)}
            >
              {l}
            </button>
          ))}
        </div>
      </div>
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}
      {data ? (
        <ValueChart key={data.range} history={data.history} name={name} since={data.since}>
          <span>
            High <b>{data.high === null ? '—' : usd(data.high)}</b>
          </span>
          <span>
            Low <b>{data.low === null ? '—' : usd(data.low)}</b>
          </span>
        </ValueChart>
      ) : (
        !error && (
          <div className="value-chart full chart-empty" role="status">
            Loading chart…
          </div>
        )
      )}
    </section>
  );
}
export function PlayerProfile({ id, api }: { id: string; api: (path: string) => Promise<any> }) {
  const [profile, setProfile] = useState<Profile | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const alive = useRef(false),
    pending = useRef(false);
  async function load(before?: string) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const data: Profile = await api(
        'public-profiles/' +
          encodeURIComponent(id) +
          (before ? '?before=' + encodeURIComponent(before) : ''),
      );
      if (alive.current)
        setProfile((old) =>
          before && old
            ? {
                ...data,
                trades: [
                  ...old.trades,
                  ...data.trades.filter((t) => !old.trades.some((x) => x.id === t.id)),
                ],
                settlements: [
                  ...(old.settlements || []),
                  ...(data.settlements || []).filter(
                    (t) => !old.settlements?.some((x) => x.id === t.id),
                  ),
                ],
              }
            : data,
        );
    } catch (e) {
      if (alive.current) setError((e as Error).message);
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
    }
  }
  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, [id]);
  return (
    <main className="player-profile">
      <a className="profile-link" href="#ticker">
        ← Live graphs
      </a>
      <h1>{profile?.person.name || 'Player profile'}</h1>
      <ProfileChart id={id} name={profile?.person.name || 'Player'} api={api} />
      <section className="panel">
        <div className="section-title">
          <h2>Positions</h2>
          <button className="secondary" disabled={busy} onClick={() => void load()}>
            Refresh trades
          </button>
        </div>
        <p className="muted">
          Every position, most recent activity first. Each entry combines its buys with its sale or
          Kalshi settlement. Removed trades are kept below for the record and don’t count toward the
          portfolio.
        </p>
        {error && (
          <p className="notice error" role="alert">
            {error}
            <button disabled={busy} onClick={() => void load(profile?.nextCursor || undefined)}>
              Retry
            </button>
          </p>
        )}
        {!profile && busy && <p role="status">Loading trades…</p>}
        {profile && (
          <>
            {!profile.positions?.length ? (
              <p className="empty">No trades reported yet.</p>
            ) : (
              <>
                <p>
                  {profile.positions.length} positions · each combines its buys and its sale or
                  settlement
                </p>
                <div className="profile-trades">
                  {profile.positions.map((p) => (
                    <PositionCard key={p.id} p={p} />
                  ))}
                </div>
              </>
            )}
            {!!profile.removed?.length && (
              <details className="removed-entries">
                <summary>
                  Removed entries ({profile.removed.length}) · corrected trades kept for the record
                </summary>
                {profile.removed.map((t) => (
                  <article className="profile-trade removed" key={t.id}>
                    <div className="section-title">
                      <h2>{t.instrument.label}</h2>
                      <span className="negative">REMOVED</span>
                    </div>
                    <p>
                      <b>{t.quantity.replace(/^-/, '')}</b> at{' '}
                      <b>{unitPrice(t.price, t.instrument.kind)}</b> ·{' '}
                      {Number(t.quantity) < 0 ? 'sell' : 'buy'}
                      {t.instrument.outcome && ` · ${t.instrument.outcome.toUpperCase()}`} · Fee{' '}
                      {preciseMoney(t.fee)}
                    </p>
                    <small>
                      Executed {dateTime(t.executedAt)} · Published {dateTime(t.publishedAt)}
                      {t.voidedAt &&
                        !t.correction &&
                        ` · Correction recorded ${dateTime(t.voidedAt)}`}
                    </small>
                    <CorrectionNote correction={t.correction} />
                  </article>
                ))}
              </details>
            )}
          </>
        )}
      </section>
    </main>
  );
}
