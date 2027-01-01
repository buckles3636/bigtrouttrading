import { CorrectionNote, type Correction } from '../components/CorrectionNote';
import { SettlementLine, TradeValueLine, type SettlementRow } from '../components/TradeValue';
import { entryText } from '../entry-text';
import { money, when } from '../format';
import type { Pond } from '../types';

type TapeProps = {
  view: Pond;
  myId: string | undefined;
  nameOf: (userId: string) => string;
  busy: boolean;
  onDelete: (tradeId: string) => void;
};

/** Trades, cash movements and settlements, newest first. */
function tapeItems(view: Pond) {
  return [
    ...view.tape.map((e) => ({ kind: 'event' as const, at: e.publishedAt as string, e })),
    ...(view.settlements || []).map((s) => ({ kind: 'settlement' as const, at: s.at, s })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

function PlayerLink({ id, name }: { id: string; name: string }) {
  return (
    <a className="profile-link" href={`#player/${id}`}>
      <b>{name}</b>
    </a>
  );
}

function SettlementRowView({ s, name }: { s: SettlementRow; name: string }) {
  return (
    <div className="tape-row">
      <span className="tape-symbol">✓</span>
      <div>
        <PlayerLink id={s.userId!} name={name} />
        <p>
          Sold {s.quantity.replace('-', '')} {s.instrument.label} · settled by Kalshi at{' '}
          {money(s.price)}
        </p>
        <SettlementLine s={s} />
      </div>
      <time>
        {when(s.at)}
        <small>Settled</small>
      </time>
    </div>
  );
}

function legSummary(l: any) {
  const follows = l.follows || (l.outcome === 'no' ? `NO: ${l.ticker}` : l.ticker);
  if (!l.bet || l.bet.trim().toLowerCase() === follows.trim().toLowerCase()) return follows;
  return `Bet: ${l.bet} · follows: ${follows}`;
}

function EventRow({ e, view, myId, nameOf, busy, onDelete }: TapeProps & { e: any }) {
  const { data } = e;
  const isTrade = data.type === 'trade';
  return (
    <div className="tape-row">
      <span className="tape-symbol">{isTrade ? '↗' : '≋'}</span>
      <div>
        <PlayerLink id={e.userId} name={nameOf(e.userId)} />
        <p>{entryText(data)}</p>
        {isTrade && data.bet && !data.instrument.legs?.length && (
          <small>
            Bet: {data.bet} · follows: {data.instrument.label}
          </small>
        )}
        {isTrade && data.instrument.legs?.length > 1 && (
          <small>
            Parlay ({data.instrument.legs.length} legs):{' '}
            {data.instrument.legs.map(legSummary).join(' + ')}
          </small>
        )}
        {isTrade && data.instrument.legs?.length === 1 && data.instrument.legs[0].tie && (
          <small>
            Whole-number line · tie returns stake · tie:{' '}
            {data.instrument.legs[0].tieFollows || data.instrument.legs[0].tie.ticker}
          </small>
        )}
        {isTrade && !e.voidedAt && (
          <TradeValueLine value={view.tapeValues?.[e.id]} quantity={data.quantity} />
        )}
        {isTrade && (
          <small>
            Executed {when(data.executedAt)} · {data.platform} · Fee {money(data.fee)}
          </small>
        )}
        {data.note && <small>{data.note}</small>}
        <CorrectionNote correction={e.correction} />
        {e.correction?.kind === 'removed' ? null : e.voidedAt ? (
          <small className="negative">
            REMOVED · {e.voidReason} · {when(e.voidedAt)}
          </small>
        ) : (
          e.userId === myId &&
          isTrade &&
          !e.correction && (
            <button className="quiet" disabled={busy} onClick={() => onDelete(e.id)}>
              Delete incorrect trade
            </button>
          )
        )}
      </div>
      <time>
        {when(e.publishedAt)}
        <small>Published</small>
      </time>
    </div>
  );
}

export function Tape(props: TapeProps) {
  return (
    <section className="panel">
      <div className="section-title">
        <h2>Big Trout Tape</h2>
        <span className="pill">
          <i /> DISCLOSURES
        </span>
      </div>
      <div className="tape">
        {tapeItems(props.view).map((item) =>
          item.kind === 'settlement' ? (
            <SettlementRowView
              key={item.s.id + item.s.userId}
              s={item.s}
              name={props.nameOf(item.s.userId!)}
            />
          ) : (
            <EventRow key={item.e.id} e={item.e} {...props} />
          ),
        )}
      </div>
    </section>
  );
}
