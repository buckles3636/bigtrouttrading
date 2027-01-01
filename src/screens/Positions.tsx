import type { Holding } from '../components/entry/shared';
import { Trout } from '../components/Trout';
import { money, when } from '../format';
import type { Portfolio } from '../types';

export function Positions({
  me,
  onRecord,
  onClosePosition,
}: {
  me: Portfolio | undefined;
  onRecord: () => void;
  onClosePosition: (holding: Holding) => void;
}) {
  return (
    <section className="panel positions">
      <div className="section-title">
        <h2>Your open positions</h2>
        <button className="secondary" onClick={onRecord}>
          Record activity
        </button>
      </div>
      {!me?.holdings.length ? (
        <div className="empty">
          <Trout />
          <h3>Still waters. First move?</h3>
          <p>Your open positions appear here after you report a trade.</p>
        </div>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Instrument</th>
                <th>Position</th>
                <th>Average entry</th>
                <th>Value</th>
                <th>Unrealized P&L</th>
                <th>Notional / margin</th>
                <th>Price source</th>
              </tr>
            </thead>
            <tbody>
              {me.holdings.map((h) => (
                <tr key={h.instrument.id}>
                  <td>
                    {h.instrument.label}
                    <small>
                      {h.instrument.legs?.length > 1
                        ? `parlay · ${h.instrument.legs.length} legs`
                        : h.instrument.legs?.length === 1
                          ? 'whole-number line · tie returns stake'
                          : h.instrument.kind}
                      {h.instrument.kind === 'perp' ? ' · Value = unrealized P&L' : ''}
                    </small>
                    <button className="secondary sell-position" onClick={() => onClosePosition(h)}>
                      {Number(h.quantity) < 0 ? 'Cover' : 'Sell'}
                    </button>
                  </td>
                  <td>
                    {h.quantity}
                    {Number(h.quantity) < 0 ? ' · SHORT' : ''}
                  </td>
                  <td>{money(h.averageEntry)}</td>
                  <td>{money(h.value)}</td>
                  <td>{money(h.unrealized)}</td>
                  <td>
                    {h.instrument.kind === 'option' ? '—' : money(h.notional)}
                    {h.instrument.kind === 'perp' && (
                      <small>
                        Margin {money(h.margin)} ·{' '}
                        {h.leverage ? Number(h.leverage).toFixed(2) : '—'}×
                      </small>
                    )}
                  </td>
                  <td>
                    {h.quote?.source || 'Awaiting reviewed mark'}
                    <small>
                      {h.quote ? when(h.quote.asOf) : 'No price yet'}
                      {h.stale ? ' · STALE' : ''}
                    </small>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted">
        Recorded futures margin: {money(me?.committedMargin || 0)} · Cash excluding recorded margin:{' '}
        {money(me?.uncommittedCash || me?.cash || 0)} · Withdrawn and retained:{' '}
        {money(me?.withdrawn || 0)} · Fees already deducted: {money(me?.fees || 0)}
      </p>
    </section>
  );
}
