import { ValueChart } from './ValueChart';
import { gainClass, signedUsd, usd } from '../format';
import type { HistoryPoint } from '../chart-math';
export type CardPlayer = {
  id: string;
  name: string;
  equity: string | null;
  prizeValue?: string | null;
  profit: string | null;
  uncommittedCash?: string | null;
  invested?: string | null;
  rebuys?: number;
  holdings: unknown[];
  history?: HistoryPoint[];
};
export const byProfit = <T extends { profit: string | null }>(players: T[]) =>
  [...players].sort((a, b) =>
    a.profit === null ? 1 : b.profit === null ? -1 : Number(b.profit) - Number(a.profit),
  );
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function CardHead({
  player: p,
  rank,
  you,
  href,
}: {
  player: CardPlayer;
  rank?: number;
  you?: boolean;
  href?: string;
}) {
  return (
    <div className="card-head">
      {rank !== undefined && (
        <span className="rank" aria-label={p.profit === null ? 'Not ranked' : `Rank ${rank}`}>
          {p.profit === null ? '—' : rank}
        </span>
      )}
      <h2>
        {href ? <a href={href}>{p.name}</a> : p.name}
        {you && <small>YOU</small>}
      </h2>
      <div className="card-value">
        <b>{p.equity === null ? 'Awaiting price' : usd(Number(p.equity))}</b>
        {p.profit !== null && (
          <span className={gainClass(Number(p.profit))}>{signedUsd(Number(p.profit))}</span>
        )}
      </div>
    </div>
  );
}
export function CardFacts({ player: p }: { player: CardPlayer }) {
  const cash = p.uncommittedCash == null ? null : Number(p.uncommittedCash),
    invested = p.invested == null ? null : Number(p.invested);
  // A negative side, such as an underwater perp, counts as nothing invested.
  const total = cash === null || invested === null ? 0 : Math.max(0, cash) + Math.max(0, invested),
    share = total > 0 ? Math.round((Math.max(0, invested!) / total) * 100) : null;
  const withdrawn =
    p.prizeValue == null || p.equity === null ? 0 : Number(p.prizeValue) - Number(p.equity);
  return (
    <p className="card-facts">
      {share !== null && (
        <>
          <span className="split" aria-hidden="true">
            <i style={{ width: `${share}%` }} />
          </span>
          <span>
            {share}% invested<span className="cash">, {100 - share}% cash</span>
          </span>
        </>
      )}
      <span>{count(p.holdings.length, 'open position')}</span>
      <span>{count(p.rebuys ?? 0, 'rebuy')}</span>
      {withdrawn >= 0.005 && <span>{usd(withdrawn)} withdrawn</span>}
    </p>
  );
}
export function PlayerCard({
  player,
  rank,
  you,
}: {
  player: CardPlayer;
  rank?: number;
  you?: boolean;
}) {
  const href = `#player/${player.id}`;
  return (
    <article className="panel portfolio">
      <CardHead player={player} rank={rank} you={you} href={href} />
      <a
        className="chart-link"
        href={href}
        aria-label={`Open ${player.name}'s detailed chart and trades`}
      >
        <ValueChart size="compact" history={player.history ?? []} name={player.name} />
      </a>
      <CardFacts player={player} />
    </article>
  );
}
