import { useEffect, useRef, useState } from 'react';
import { api } from './client';
import { visiblePoll } from './poll';
import type { Pond } from './types';

/** The live competition data: `pond` when signed in, `publicPond` for visitors. */
export function usePond() {
  const [pond, setPond] = useState<Pond | null>(null);
  const [publicPond, setPublicPond] = useState<Pond | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // Bumped on sign-out so that a request already in flight cannot sign the page back in.
  const authEpoch = useRef(0);
  const job = useRef<Promise<void> | null>(null);

  async function load() {
    const epoch = authEpoch.current;
    try {
      const result = await api('pond');
      if (epoch !== authEpoch.current) return;
      setPond(result.me ? result : null);
      setPublicPond(result.me ? null : result);
      setError('');
    } catch (e) {
      if (epoch !== authEpoch.current) return;
      if ((e as { status?: number }).status === 401) {
        setPond(null);
        setError('');
      } else setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  /** `force` waits out a request in flight, then fetches again. */
  async function refresh(force = false) {
    if (force && job.current) await job.current;
    if (job.current) return job.current;
    const started = load();
    job.current = started;
    try {
      await started;
    } finally {
      job.current = null;
    }
  }

  async function signOut() {
    authEpoch.current++;
    await api('logout', {});
    setPond(null);
  }

  useEffect(() => {
    void refresh();
    return visiblePoll(() => refresh());
  }, []);

  return { pond, publicPond, loading, error, clearError: () => setError(''), refresh, signOut };
}
