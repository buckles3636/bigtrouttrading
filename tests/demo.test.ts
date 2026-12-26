import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDemo } from '../scripts/demo.ts';
import { calculate, type Quote } from '../server/ledger.ts';
// A weekday in session and a weekend night: closed markets must not change the story.
for (const now of ['2026-12-23T18:00:00Z', '2027-03-07T05:00:00Z'])
  test(`demo built at ${now} agrees with the ledger`, () => {
    const demo = buildDemo(Date.parse(now)),
      quotes: Record<string, Quote> = {};
    for (const q of demo.quotes)
      if (!quotes[q.instrumentId] || q.asOf >= quotes[q.instrumentId].asOf)
        quotes[q.instrumentId] = q;
    const people = demo.users.map((u) => {
      const events = demo.events.filter((e) => e.userId === u.id),
        rows = demo.snapshots.filter((s) => s.userId === u.id),
        last = rows.at(-1)!;
      const p = calculate(events, { stake: '100', rebuyBelow: '20' }, quotes, Date.parse(now));
      assert.equal(last.at, new Date(now).toISOString());
      assert.equal(last.equity, p.equity, u.name);
      assert.equal(last.profit, p.profit, u.name);
      assert.equal(last.stale, false, u.name);
      assert.ok(rows.every((r, i) => !i || r.at >= rows[i - 1].at));
      return {
        profit: Number(p.profit),
        rebuys: p.rebuys,
        gaps: rows.filter((r) => r.equity === null).length,
        stale: rows.filter((r) => r.stale && r.equity !== null).length,
        settled: p.settled.length,
      };
    });
    assert.equal(people.length, 8);
    assert.deepEqual(people.map((p) => p.rebuys).filter(Boolean), [1]);
    assert.ok(people.some((p) => p.profit < 0 && !p.rebuys) && people.some((p) => p.profit > 100));
    assert.equal(people.filter((p) => p.gaps).length, 1);
    assert.equal(people.filter((p) => p.stale).length, 1);
    assert.ok(people.some((p) => p.settled === 2));
    assert.deepEqual(
      [
        ...new Set(
          demo.events.flatMap((e) => (e.data.type === 'trade' ? [e.data.instrument.kind] : [])),
        ),
      ].sort(),
      ['crypto', 'etf', 'option', 'perp', 'prediction', 'stock'],
    );
    assert.ok(demo.events.every((e) => Date.parse(e.publishedAt) <= Date.parse(now)));
  });
