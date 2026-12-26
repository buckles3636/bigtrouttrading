import type { Event } from './ledger.ts';

/** What everybody sees about an entry the admin changed: what was done, why, and what stood there before. */
export type PublicCorrection = {
  kind: 'added' | 'edited' | 'removed';
  reason: string | null;
  at: string;
  original?: Event['data'];
};

const iso = (value: string | Date) => new Date(value).toISOString();

export function publicCorrections(all: Event[]) {
  const byId = new Map(all.map((e) => [e.id, e]));
  /** Entries whose replacement speaks for them. */
  const replaced = new Set(all.flatMap((e) => (e.replaces ? [e.replaces] : [])));
  const found = new Map<string, PublicCorrection>();
  for (const e of all) {
    if (e.voidedAt && e.voidedByAdmin && !replaced.has(e.id))
      found.set(e.id, { kind: 'removed', reason: e.voidReason ?? null, at: iso(e.voidedAt) });
    else if (e.byAdmin) {
      let first = e;
      while (first.replaces) first = byId.get(first.replaces)!;
      found.set(e.id, {
        kind: e.replaces ? 'edited' : 'added',
        reason: e.createdReason ?? null,
        at: iso(e.recordedAt!),
        ...(first === e ? {} : { original: first.data }),
      });
    }
  }
  return { replaced, corrections: found };
}
