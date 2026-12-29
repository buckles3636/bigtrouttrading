import type { WinChances } from '../../shared/competition';
import { gainClass, signedUsd } from '../format';
import { percent } from './percent';
import type { CardPlayer } from './PlayerCard';

export function WinChancesTable({
  chances,
  players,
  myId,
}: {
  chances: WinChances;
  players: CardPlayer[];
  myId?: string;
}) {
  const player = new Map(players.map((p) => [p.id, p]));
  const profit = (id: string) => Number(player.get(id)?.profit ?? 0);
  const rows = [...chances.players].sort(
    (a, b) => b.chance - a.chance || profit(b.id) - profit(a.id),
  );
  const waiting = chances.open.length > 0;
  return (
    <section className="panel win-chances" aria-labelledby="win-chances-title">
      <h2 id="win-chances-title">{waiting ? 'Chance of winning' : 'Final result'}</h2>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th scope="col">Player</th>
              <th scope="col">Chance</th>
              <th scope="col">{waiting ? 'Profit now' : 'Profit'}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ id, chance }) => (
              <tr key={id}>
                <th scope="row">
                  <a href={`#player/${id}`}>{player.get(id)?.name ?? 'Participant'}</a>
                  {id === myId && <small>YOU</small>}
                </th>
                <td>
                  <span className="chance">
                    <b>{percent(chance)}</b>
                    <span className="chance-bar" aria-hidden="true">
                      <i style={{ width: `${chance * 100}%` }} />
                    </span>
                  </span>
                </td>
                <td className={gainClass(profit(id))}>{signedUsd(profit(id))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {waiting && (
        <>
          <h3>Bets still to finish</h3>
          <ul>
            {chances.open.map((bet) => (
              <li key={bet.playerId + bet.label}>
                <b>{percent(bet.chance)}</b>
                <span>
                  {player.get(bet.playerId)?.name}: {bet.label}
                </span>
              </li>
            ))}
          </ul>
          <p className="muted">
            Estimated from Kalshi prices about once a minute, as if separate games do not affect
            each other.
          </p>
        </>
      )}
    </section>
  );
}
