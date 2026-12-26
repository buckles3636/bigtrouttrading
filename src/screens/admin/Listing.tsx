import type { ReactNode } from 'react';

/** The states every admin list shares: loading, failed, and more to load. */
export function Listing({
  list,
  next,
  children,
}: {
  list: {
    data: unknown;
    error: string;
    busy: boolean;
    reload: () => Promise<void>;
    more: (before: string | number) => Promise<void>;
  };
  next?: string | number | null;
  children: ReactNode;
}) {
  return (
    <>
      {list.error && (
        <p className="notice error form-notice" role="alert">
          {list.error}
          <button onClick={() => void list.reload()}>Retry</button>
        </p>
      )}
      {list.data
        ? children
        : !list.error && (
            <p className="empty" role="status">
              Loading…
            </p>
          )}
      {next && (
        <button className="secondary" disabled={list.busy} onClick={() => void list.more(next)}>
          {list.busy ? 'Loading…' : 'Show older'}
        </button>
      )}
    </>
  );
}
