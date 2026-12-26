import { Trout } from '../components/Trout';
import { duration } from '../schedule';
import { settings } from '../settings';
import { AuthPanel, type AuthProps } from './AuthPanel';

/** The landing page for visitors, with the sign-in panel. */
export function Welcome({ onWatch, ...auth }: AuthProps & { onWatch: () => void }) {
  const { stake } = settings;
  const { count, word, unit } = duration();
  return (
    <main className="welcome">
      <section className="welcome-copy">
        <div className="eyebrow">ONE POND. ONE WINNER.</div>
        <h1>
          SMALL STACKS.
          <br />
          <span>BIG TROUT.</span>
        </h1>
        <p className="intro">
          ${stake} in. {word} {unit}. Trade your way to the top.
          <br />
          When the pond closes, the biggest trout eats.
        </p>
        <button id="open-ticker" className="secondary ticker-launch" onClick={onWatch}>
          ⛶ Watch live graphs · No login needed
        </button>
        <div className="hero-fish">
          <Trout />
          <span className="fish-tag">$TROUT / THE POND</span>
        </div>
        <div className="hero-stats">
          <div>
            <b>${stake}</b>
            <span>STARTING CAPITAL</span>
          </div>
          <div>
            <b>
              {count} {unit.toUpperCase()}
            </b>
            <span>TO MAKE YOUR MOVE</span>
          </div>
          <div>
            <b>1 BIG TROUT</b>
            <span>TAKES THE POND</span>
          </div>
        </div>
      </section>
      <AuthPanel {...auth} />
    </main>
  );
}
