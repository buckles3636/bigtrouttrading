import { useEffect, useState } from 'react';
import { api } from './client';
import { visiblePoll } from './poll';
import type { PublicBoard } from './types';

/** The public graphs, polled only while a page needs them before the pond has loaded. */
export function usePublicBoard(wanted: boolean, pondLoaded: boolean) {
  const [board, setBoard] = useState<PublicBoard | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!wanted || pondLoaded) return;
    let active = true;
    const stop = visiblePoll(async () => {
      try {
        const data = await api('public-board');
        if (active) {
          setBoard(data);
          setError('');
        }
      } catch (e) {
        if (active) setError((e as Error).message);
      }
    });
    return () => {
      active = false;
      stop();
    };
  }, [wanted, pondLoaded]);
  return { board, error };
}
