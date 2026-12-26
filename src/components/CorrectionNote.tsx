import { entryText } from '../entry-text';
import { when } from '../format';

/** What the administrator did to an entry, as everyone may see it. */
export type Correction = {
  kind: 'added' | 'edited' | 'removed';
  reason: string | null;
  at: string;
  /** The entry as first recorded. */
  original?: any;
};
const names = { added: 'Added by admin', edited: 'Edited by admin', removed: 'Removed by admin' };

export function CorrectionNote({ correction }: { correction?: Correction | null }) {
  if (!correction) return null;
  const { kind, reason, at, original } = correction;
  return (
    <small className="correction">
      <span className={`tag ${kind === 'removed' ? 'warn' : ''}`}>{names[kind]}</span>{' '}
      {reason && `${reason} · `}
      {when(at)}
      {original && <span>Was: {entryText({ type: 'trade', ...original })}</span>}
    </small>
  );
}
