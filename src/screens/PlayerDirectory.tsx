import { PlayerCard, type CardPlayer } from '../components/PlayerCard';
import { ChartKey } from '../components/ValueChart';

export function PlayerDirectory({
  players,
  loading,
  error,
}: {
  players: CardPlayer[];
  loading: boolean;
  error: string;
}) {
  return (
    <main>
      <a className="profile-link" href="#">
        ← Back to the pond
      </a>
      <h1>THE PLAYERS.</h1>
      <p className="muted">
        Choose a player to see their complete reported trade history. No login needed.
      </p>
      {error && (
        <p role="alert" className="notice error">
          {error}
        </p>
      )}
      {loading ? (
        <p role="status">Loading players…</p>
      ) : (
        <>
          <ChartKey />
          <div className="portfolio-grid">
            {players.map((p) => (
              <PlayerCard key={p.id} player={p} />
            ))}
            {!players.length && <p>No participants yet.</p>}
          </div>
        </>
      )}
    </main>
  );
}
