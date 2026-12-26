import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  areaPaths,
  baselinePath,
  dateTicks as ticks,
  dateTicks as zoned,
  linePaths,
  runs,
  summarize,
  tickerRows,
  tickLabel,
  toPoints as points,
  valueDomain,
  valueTicks,
  type HistoryPoint,
} from '../src/chart-math.ts';
import { signedUsd } from '../src/format.ts';
import { withCurrent } from '../server/board.ts';
import { calculate, type Event } from '../server/ledger.ts';
const toPoints = (history: Parameters<typeof points>[0]) => points(history, 100);
const dateTicks = (start: number, end: number, max: number) =>
  ticks(start, end, max, 'America/Chicago');
const T0 = Date.parse('2026-10-01T00:00:00Z'),
  at = (m: number) => new Date(T0 + m * 60000).toISOString();
const h = (
  m: number,
  equity: number | null,
  profit: number | null = equity === null ? null : equity - 100,
  stale = false,
): HistoryPoint & { profit: string | null } => ({
  at: at(m),
  equity: equity === null ? null : String(equity),
  profit: profit === null ? null : String(profit),
  stale,
});
const x = (t: number) => (t - T0) / 60000,
  y = (v: number) => v;

const terms = { stake: '100', rebuyBelow: '20' };
test('a missing valuation breaks the line and the fill, and is never bridged', () => {
  const p = toPoints([h(0, 100), h(1, 110), h(2, null), h(3, 120), h(4, 125)]);
  assert.deepEqual(
    runs(p).map((r) => r.length),
    [2, 2],
  );
  assert.equal(linePaths(p, x, y).solid, 'M0.0,100.0L1.0,110.0M3.0,120.0L4.0,125.0');
  assert.equal(areaPaths(p, x, y).gain.split('Z').length - 1, 2);
  assert.equal(areaPaths(p, x, y).loss, '');
  assert.equal(p[2].paidIn, 100); // Money put in is still known during the gap.
});
test('only the stretch valued at last available prices is dashed', () => {
  const { solid, dashed } = linePaths(
    toPoints([h(0, 100), h(1, 101), h(2, 101, 1, true), h(3, 101, 1, true), h(4, 103)]),
    x,
    y,
  );
  assert.equal(dashed, 'M1.0,101.0L2.0,101.0L3.0,101.0');
  assert.equal(solid, 'M0.0,100.0L1.0,101.0M3.0,101.0L4.0,103.0');
});
test('money put in steps up at a rebuy and the fill follows it', () => {
  const p = toPoints([h(0, 100), h(5, 19), h(5, 100, -81), h(9, 120, -61)]);
  assert.equal(baselinePath(p, x, y), 'M0.0,100.0H5.0V181.0H9.0');
  assert.deepEqual(areaPaths(p, x, y), {
    gain: '',
    loss: 'M0.0,100.0L5.0,19.0L5.0,100.0L9.0,120.0V181.0H5.0V100.0H0.0Z',
  });
});
test('area fills split cleanly at crossings between loss and gain', () => {
  const crossed = toPoints([h(0, 90), h(10, 110), h(20, 120)]);
  assert.deepEqual(areaPaths(crossed, x, y), {
    gain: 'M5.0,100.0L10.0,110.0L20.0,120.0V100.0H5.0Z',
    loss: 'M0.0,90.0L5.0,100.0V100.0H0.0Z',
  });
  const underwater = toPoints([h(0, 42), h(5, 44)]);
  assert.deepEqual(areaPaths(underwater, x, y, 0), {
    gain: '',
    loss: 'M0.0,42.0L5.0,44.0V0.0H0.0Z',
  });
});
test('headline gain equals the card profit, and a rebuy inside the window is not a gain', () => {
  const s = summarize(toPoints([h(0, 60, -40), h(1, 19, -81), h(2, 100, -81), h(3, 110, -71)]));
  assert.deepEqual(s, { value: 110, gain: -71, windowChange: -31, paidIn: 181 });
  // Retained withdrawals count towards profit, so they lower the money still in play.
  const w = summarize(toPoints([h(0, 100), h(1, 90, 20)]));
  assert.equal(w.gain, 20);
  assert.equal(w.value! - w.paidIn!, 20);
  assert.equal(summarize(toPoints([h(0, 100), h(1, null)])).value, null);
});
test('headline from real ledger events matches calculate()', () => {
  const events = [
    { type: 'initial', amount: '100', note: '' },
    { type: 'fee', amount: '85.5', note: '' },
    { type: 'rebuy', amount: '85.5', note: '' },
    { type: 'income', amount: '7.25', note: '' },
  ].map((data, i) => ({ id: String(i), userId: 'u', publishedAt: at(i), data }) as Event);
  const history = events.map((e, i) => {
    const p = calculate(events.slice(0, i + 1), terms);
    return { at: e.publishedAt, equity: p.equity, profit: p.profit, stale: false };
  });
  const card = calculate(events, terms),
    s = summarize(toPoints(history));
  assert.equal(s.gain, Number(card.profit));
  assert.equal(s.paidIn, Number(card.capital));
  assert.equal(s.value, Number(card.equity));
});
test('the line ends on the valuation shown beside it', () => {
  const history = [h(0, 100), h(1, 104)],
    now = { equity: '104.00', profit: '4', holdings: [] };
  assert.equal(withCurrent(history, now, at(9)), history);
  const moved = withCurrent(
    history,
    { equity: '107', profit: '7', holdings: [{ stale: true }] },
    at(9),
  );
  assert.deepEqual(moved.at(-1), { at: at(9), equity: '107', profit: '7', stale: true });
  assert.equal(
    withCurrent(history, { equity: null, profit: null, holdings: [{ stale: true }] }, at(9)).at(-1)!
      .equity,
    null,
  );
});
test('the baseline stays in view unless it would flatten the line', () => {
  const quiet = toPoints([h(0, 182), h(1, 184)]);
  assert.equal(valueDomain(quiet, false).baseline, false);
  assert.ok(valueDomain(quiet, false).lo > 170);
  assert.equal(valueDomain(quiet, true).baseline, true);
  assert.ok(valueDomain(quiet, true).lo <= 100);
  const flat = valueDomain(toPoints([h(0, 100), h(1, 100)]), true);
  assert.ok(flat.hi - flat.lo >= 2);
  const single = valueDomain(toPoints([h(0, 100)]), true);
  assert.ok(single.lo < 100 && single.hi > 100);
});
test('value ticks are round and stay in range', () => {
  assert.deepEqual(valueTicks(84, 289, 4), [100, 150, 200, 250]);
  assert.deepEqual(valueTicks(98.84, 101.16, 5), [99, 99.5, 100, 100.5, 101]);
  for (const [lo, hi, n] of [
    [17, 188, 3],
    [-40, 60, 4],
    [0, 12, 2],
    [9000, 41000, 4],
    [99.99, 100.01, 3],
  ] as const) {
    const t = valueTicks(lo, hi, n);
    assert.ok(t.length >= 2 && t.length <= n * 2, `${lo}-${hi}: ${t}`);
    assert.ok(t.every((v) => v >= lo - 1e-6 && v <= hi + 1e-6));
  }
  assert.equal(tickLabel(100, [100, 150]), '$100');
  assert.equal(tickLabel(99.5, [99.5, 100]), '$99.50');
  assert.equal(tickLabel(-20, [-20, 0]), '−$20');
  assert.equal(tickLabel(12500, [10000, 12500]), '$12.5K');
});
test('date ticks land on Central Time boundaries across a clock change', () => {
  const start = Date.parse('2026-10-29T17:00:00Z'),
    end = Date.parse('2026-11-04T17:00:00Z');
  assert.deepEqual(
    dateTicks(start, end, 6).map((d) => new Date(d.t).toISOString()),
    [
      '2026-10-30T05:00:00.000Z',
      '2026-10-31T05:00:00.000Z',
      '2026-11-01T05:00:00.000Z',
      '2026-11-02T06:00:00.000Z',
      '2026-11-03T06:00:00.000Z',
      '2026-11-04T06:00:00.000Z',
    ],
  );
  const day = dateTicks(Date.parse('2026-11-01T00:00:00Z'), Date.parse('2026-11-02T00:00:00Z'), 8);
  assert.deepEqual(
    day.map((d) => d.label),
    ['9 PM', 'Nov 1', '3 AM', '6 AM', '9 AM', '12 PM', '3 PM', '6 PM'],
  );
  assert.deepEqual(
    dateTicks(Date.parse('2026-09-29T17:00:00Z'), Date.parse('2026-12-29T18:00:00Z'), 4).map(
      (d) => d.label,
    ),
    ['Oct', 'Nov', 'Dec'],
  );
  assert.deepEqual(dateTicks(start, start, 5), []);
});
test('date ticks follow the local clock in other zones', () => {
  const at = (timeZone: string, from: string, to: string, max: number) =>
    zoned(Date.parse(from), Date.parse(to), max, timeZone).map((d) => d.label);
  // Half and three-quarter hour offsets.
  assert.deepEqual(at('Asia/Kolkata', '2026-11-01T00:00:00Z', '2026-11-02T00:00:00Z', 8), [
    '6 AM',
    '9 AM',
    '12 PM',
    '3 PM',
    '6 PM',
    '9 PM',
    'Nov 2',
    '3 AM',
  ]);
  assert.ok(at('Asia/Kathmandu', '2026-11-01T00:00:00Z', '2026-11-01T06:00:00Z', 8).length > 2);
  // East of Greenwich, midnight ticks across a clock change (Sydney springs forward on October 4).
  assert.deepEqual(
    zoned(
      Date.parse('2026-10-01T00:00:00Z'),
      Date.parse('2026-10-07T00:00:00Z'),
      6,
      'Australia/Sydney',
    ).map((d) => new Date(d.t).toISOString().slice(11, 16)),
    ['14:00', '14:00', '14:00', '13:00', '13:00', '13:00'],
  );
});
test('the ticker uses every row fully for 1 to 16 players', () => {
  for (let n = 1; n <= 16; n++)
    for (const [w, height] of [
      [1240, 610],
      [1400, 790],
      [1880, 960],
    ]) {
      const rows = tickerRows(n, w, height);
      assert.equal(
        rows.reduce((a, b) => a + b, 0),
        n,
      );
      assert.ok(Math.max(...rows) - Math.min(...rows) <= 1);
      assert.ok(w / Math.max(...rows) >= 240 && height / rows.length >= 120, `${n}: ${rows}`);
    }
  assert.deepEqual(tickerRows(8, 1240, 610), [4, 4]);
  assert.deepEqual(tickerRows(6, 1240, 610), [3, 3]);
  assert.deepEqual(tickerRows(16, 1240, 610), [4, 4, 4, 4]);
});
test('money rounds to zero without a sign', () => {
  assert.equal(signedUsd(-0.001), '$0.00');
  assert.equal(signedUsd(-3.72), '−$3.72');
  assert.equal(signedUsd(82.29), '+$82.29');
});
