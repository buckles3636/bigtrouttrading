import { useEffect, useRef, useState } from 'react';
import { api } from '../../client';

export type AdminEntry = {
  id: string;
  userId: string;
  name: string;
  /** What the site calls the instrument. */
  label: string | null;
  publishedAt: string;
  voidedAt: string | null;
  voidReason: string | null;
  voidedByAdmin: boolean;
  byAdmin: boolean;
  createdReason: string | null;
  replaces: string | null;
  replacedBy: string | null;
  data: any;
};
export type Player = {
  id: string;
  name: string;
  value: string | null;
  profit: string | null;
  rebuys: number;
  lastTrade: string | null;
  email: string | null;
  emailVerified: boolean;
};
export type Standing = { value: string | null; profit: string | null; rank: number | null };
export type Effect = {
  before: Standing;
  after: Standing;
  rebuy: string | null;
  warnings: string[];
  leverage: string | null;
  version: string;
};

/** Reads one admin list, again whenever `path` changes. `more` adds the page after a cursor. */
export function useAdmin<T>(path: string, join?: (shown: T, page: T) => T) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const latest = useRef(0);
  // A reload that was asked for before the path changed must still read the new one.
  const current = useRef(path);
  current.current = path;
  async function load(before?: string | number) {
    const run = ++latest.current;
    setBusy(true);
    setError('');
    try {
      const url = 'admin/' + current.current;
      const page: T = await api(
        before ? `${url}${url.includes('?') ? '&' : '?'}before=${before}` : url,
      );
      if (run === latest.current) setData((shown) => (before && shown ? join!(shown, page) : page));
    } catch (e) {
      if (run === latest.current) setError((e as Error).message);
    } finally {
      if (run === latest.current) setBusy(false);
    }
  }
  useEffect(() => {
    void load();
    return () => {
      latest.current++;
    };
  }, [path]);
  return { data, error, busy, reload: () => load(), more: load };
}
