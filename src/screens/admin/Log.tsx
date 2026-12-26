import { money, when } from '../../format';
import { entryText } from '../../entry-text';
import { useAdmin, type Effect } from './data';
import { Listing } from './Listing';

type Action = {
  id: string;
  at: string;
  action: 'create' | 'edit' | 'delete' | 'price' | 'reset-link';
  reason: string | null;
  admin: string;
  player: string | null;
  request: any;
  details: Partial<Effect>;
  was: any;
  now: any;
  wasLabel: string | null;
  nowLabel: string | null;
};
const names: Record<Action['action'], string> = {
  create: 'Added an entry',
  edit: 'Edited an entry',
  delete: 'Removed an entry',
  price: 'Recorded a price',
  'reset-link': 'Made a reset link',
};

function Row({ a }: { a: Action }) {
  const { before, after, rebuy } = a.details;
  return (
    <li className="admin-row log-row">
      <div>
        <b>
          {names[a.action]}
          {a.player && ` · ${a.player}`}
        </b>
        {a.was && (
          <p>
            {a.now ? (
              <s>{entryText(a.was, a.wasLabel ?? undefined)}</s>
            ) : (
              entryText(a.was, a.wasLabel ?? undefined)
            )}
          </p>
        )}
        {a.now && <p>{entryText(a.now, a.nowLabel ?? undefined)}</p>}
        {a.action === 'price' && (
          <p>
            {a.request.instrumentId} at {money(a.request.price)}
          </p>
        )}
        {a.reason && <small>{a.reason}</small>}
        {before && after && (
          <small>
            Value {money(before.value)} → {money(after.value)}
            {rebuy && ` · set off a rebuy of ${money(rebuy)}`}
          </small>
        )}
        {a.request.overrideLeverage && (
          <small>
            <span className="tag warn">Leverage check overridden</span>
          </small>
        )}
      </div>
      <time>
        {when(a.at)}
        <small>{a.admin}</small>
      </time>
    </li>
  );
}

export function Log() {
  const list = useAdmin<{ actions: Action[]; next: string | null }>('log', (shown, page) => ({
    ...page,
    actions: [...shown.actions, ...page.actions],
  }));
  return (
    <section className="panel">
      <div className="section-title">
        <h2>What admins did</h2>
      </div>
      <Listing list={list} next={list.data?.next}>
        {list.data?.actions.length ? (
          <ul className="admin-list">
            {list.data.actions.map((a) => (
              <Row key={a.id} a={a} />
            ))}
          </ul>
        ) : (
          <p className="empty">Nothing yet. Every correction, price and reset link lands here.</p>
        )}
      </Listing>
    </section>
  );
}
