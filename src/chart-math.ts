// Pure chart maths, shared by every size of ValueChart.
export type HistoryPoint = {
  at: string;
  equity: string | null;
  profit?: string | null;
  stale: boolean;
};
export type ChartPoint = {
  t: number;
  value: number | null;
  paidIn: number | null;
  profit: number | null;
  stale: boolean;
};
export type Valued = ChartPoint & { value: number; paidIn: number };

// Value minus profit is the money put in (less anything withdrawn). A missing valuation says nothing about it, so carry it forward.
export function toPoints(history: HistoryPoint[], stake: number): ChartPoint[] {
  let paidIn: number | null = null;
  return history.map((h) => {
    const value = h.equity === null ? null : Number(h.equity),
      profit = h.profit == null ? null : Number(h.profit);
    if (value !== null && profit !== null) paidIn = Math.round((value - profit) * 1e6) / 1e6;
    return {
      t: Date.parse(h.at),
      value,
      paidIn: paidIn ?? (value === null ? null : stake),
      profit,
      stale: h.stale,
    };
  });
}
export const valued = (points: ChartPoint[]) => points.filter((p): p is Valued => p.value !== null);

// Overall gain is value minus money put in. A window's change compares gains, so a rebuy inside it never counts as profit.
export function summarize(points: ChartPoint[]) {
  const known = valued(points),
    last = points.at(-1);
  if (!last || last.value === null)
    return { value: null, gain: null, windowChange: null, paidIn: last?.paidIn ?? null };
  const gain = (p: Valued) => p.profit ?? p.value - p.paidIn,
    end = known.at(-1)!;
  return {
    value: end.value,
    gain: gain(end),
    windowChange: gain(end) - gain(known[0]),
    paidIn: end.paidIn,
  };
}

// Unbroken stretches: a missing valuation always ends one.
export function runs(points: ChartPoint[]): Valued[][] {
  const out: Valued[][] = [];
  let run: Valued[] = [];
  for (const p of points) {
    if (p.value === null) {
      if (run.length) out.push(run);
      run = [];
    } else run.push(p as Valued);
  }
  if (run.length) out.push(run);
  return out;
}
type Scale = (n: number) => number;
const f = (n: number) => n.toFixed(1);
// A point covers the time since the one before it, so the line leading to a stale point is dashed.
export function linePaths(points: ChartPoint[], x: Scale, y: Scale) {
  let solid = '',
    dashed = '';
  for (const run of runs(points))
    for (let i = 1, previous: boolean | null = null; i < run.length; i++) {
      const a = run[i - 1],
        b = run[i],
        step = `${previous === b.stale ? '' : `M${f(x(a.t))},${f(y(a.value))}`}L${f(x(b.t))},${f(y(b.value))}`;
      if (b.stale) dashed += step;
      else solid += step;
      previous = b.stale;
    }
  return { solid, dashed };
}
export function baselinePath(points: ChartPoint[], x: Scale, y: Scale) {
  const known = points.filter((p) => p.paidIn !== null);
  if (!known.length) return '';
  let path = `M${f(x(known[0].t))},${f(y(known[0].paidIn!))}`;
  for (let i = 1; i < known.length; i++)
    if (known[i].paidIn !== known[i - 1].paidIn)
      path += `H${f(x(known[i].t))}V${f(y(known[i].paidIn!))}`;
  return path + `H${f(x(known.at(-1)!.t))}`;
}
type Segment = { x0: number; y0: number; x1: number; y1: number; base: number };

function polygonPath(segments: Segment[]) {
  if (!segments.length) return '';
  let path = `M${f(segments[0].x0)},${f(segments[0].y0)}`;
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    if (i > 0 && (s.x0 !== segments[i - 1].x1 || s.y0 !== segments[i - 1].y1))
      path += `L${f(s.x0)},${f(s.y0)}`;
    path += `L${f(s.x1)},${f(s.y1)}`;
  }
  path += `V${f(segments.at(-1)!.base)}`;
  for (let i = segments.length - 1; i > 0; i--)
    if (segments[i].base !== segments[i - 1].base)
      path += `H${f(segments[i].x0)}V${f(segments[i - 1].base)}`;
  return path + `H${f(segments[0].x0)}Z`;
}

// Fills between the line and money put in (or down to a floor when that is out of view), split into gain and loss.
export function areaPaths(points: ChartPoint[], x: Scale, y: Scale, floor: number | null = null) {
  let gain = '',
    loss = '',
    side: 'gain' | 'loss' | null = null,
    group: Segment[] = [];
  const flush = () => {
    if (!group.length || !side) return;
    if (side === 'gain') gain += polygonPath(group);
    else loss += polygonPath(group);
    group = [];
    side = null;
  };
  const push = (next: 'gain' | 'loss', segment: Segment) => {
    if (side !== next) {
      flush();
      side = next;
    }
    group.push(segment);
  };
  for (const run of runs(points)) {
    for (let i = 1; i < run.length; i++) {
      const a = run[i - 1],
        b = run[i],
        xa = x(a.t),
        xb = x(b.t);
      if (xa === xb) continue;
      const ya = y(a.value),
        yb = y(b.value),
        paid = a.paidIn,
        base = floor ?? y(paid),
        da = a.value - paid,
        db = b.value - paid;
      if (da >= 0 && db >= 0) {
        if (da > 0 || db > 0 || floor !== null)
          push('gain', { x0: xa, y0: ya, x1: xb, y1: yb, base });
        else flush();
      } else if (da <= 0 && db <= 0) {
        push('loss', { x0: xa, y0: ya, x1: xb, y1: yb, base });
      } else {
        const frac = (paid - a.value) / (b.value - a.value),
          xm = xa + frac * (xb - xa),
          ym = y(paid);
        push(da < 0 ? 'loss' : 'gain', { x0: xa, y0: ya, x1: xm, y1: ym, base });
        push(db < 0 ? 'loss' : 'gain', { x0: xm, y0: ym, x1: xb, y1: yb, base });
      }
    }
    flush();
  }
  return { gain, loss };
}

// Money put in stays in view unless it would squash the line (a quiet day far above it).
export function valueDomain(points: ChartPoint[], alwaysBaseline: boolean) {
  const known = valued(points),
    values = known.map((p) => p.value),
    paid = known.map((p) => p.paidIn);
  if (!known.length) return { lo: 0, hi: 1, baseline: false };
  let lo = Math.min(...values),
    hi = Math.max(...values);
  const least = Math.max(2, hi * 0.02),
    all = [Math.min(lo, ...paid), Math.max(hi, ...paid)],
    baseline = alwaysBaseline || all[1] - all[0] <= 3 * Math.max(hi - lo, least);
  if (baseline) [lo, hi] = all;
  const short = Math.max(0, least - (hi - lo)) / 2,
    pad = (hi - lo + 2 * short) * 0.08;
  return { lo: lo - short - pad, hi: hi + short + pad, baseline };
}
// Round steps only; picks the one whose tick count comes closest to what fits.
export function valueTicks(lo: number, hi: number, count: number) {
  let best: number[] = [];
  for (
    let size = 10 ** Math.floor(Math.log10(Math.max(hi - lo, 0.01)) - 2);
    size <= (hi - lo) * 10;
    size *= 10
  )
    for (const m of size > 0.99 && size < 1.01 ? [1, 2, 5] : [1, 2, 2.5, 5]) {
      const step = m * size;
      if (step < 0.0099 || (hi - lo) / step > count * 3) continue;
      const ticks: number[] = [];
      for (let k = Math.ceil(lo / step - 1e-9); k * step <= hi + step * 1e-9; k++)
        ticks.push(Math.round(k * step * 100) / 100 + 0);
      if (!best.length || Math.abs(ticks.length - count) < Math.abs(best.length - count))
        best = ticks;
    }
  return best;
}
export function tickLabel(v: number, ticks: number[]) {
  if (Math.max(...ticks.map(Math.abs)) >= 10000)
    return `${v < 0 ? '−' : ''}$${+(Math.abs(v) / 1000).toFixed(1)}K`;
  return `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', ticks.every(Number.isInteger) ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const MIN = 60000,
  HOUR = 60 * MIN,
  DAY = 24 * HOUR;
function formatters(timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  });
  const label = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('en-US', { timeZone, ...options });
  return {
    offset: (t: number) => {
      const p = Object.fromEntries(parts.formatToParts(t).map((x) => [x.type, +x.value]));
      return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(t / MIN) * MIN;
    },
    dayLabel: label({ month: 'short', day: 'numeric' }),
    monthLabel: label({ month: 'short' }),
    hourLabel: label({ hour: 'numeric' }),
    minuteLabel: label({ hour: 'numeric', minute: '2-digit' }),
  };
}
// Ticks land on the time zone's minutes, hours, midnights, Mondays or firsts of the month: the finest that fits.
export function dateTicks(
  start: number,
  end: number,
  max: number,
  timeZone: string,
): { t: number; label: string }[] {
  if (!(end > start) || max < 1) return [];
  const { offset, dayLabel, monthLabel, hourLabel, minuteLabel } = formatters(timeZone);
  for (const size of [MIN, 5 * MIN, 15 * MIN, 30 * MIN, HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR]) {
    if ((end - start) / size > max + 2) continue;
    // Every UTC offset is a multiple of 15 minutes, so this step reaches local boundaries in all
    // zones, and a clock change inside the range can't shift later ticks off them.
    const step = Math.min(size, 15 * MIN),
      out = [];
    for (let t = Math.ceil(start / step) * step; t <= end; t += step) {
      const local = t + offset(t);
      if (local % size === 0)
        out.push({
          t,
          label:
            local % DAY === 0
              ? dayLabel.format(t)
              : size < HOUR
                ? minuteLabel.format(t)
                : hourLabel.format(t),
        });
    }
    if (out.length <= max) return out;
  }
  const days: { t: number; local: Date; n: number }[] = [];
  // The second lookup corrects a first guess that fell on the far side of a clock change.
  for (let n = Math.floor((start + offset(start)) / DAY); ; n++) {
    const t = n * DAY - offset(n * DAY - offset(n * DAY));
    if (t > end) break;
    if (t >= start) days.push({ t, local: new Date(n * DAY), n });
  }
  for (const every of [1, 2, 7, 14]) {
    const out = days.filter((d) => (every < 7 ? d.n % every === 0 : (d.n + 3) % every === 0));
    if (out.length <= max) return out.map((d) => ({ t: d.t, label: dayLabel.format(d.t) }));
  }
  for (const every of [1, 2, 3, 6, 12]) {
    const out = days.filter(
      (d) => d.local.getUTCDate() === 1 && d.local.getUTCMonth() % every === 0,
    );
    if (out.length <= max) return out.map((d) => ({ t: d.t, label: monthLabel.format(d.t) }));
  }
  return [];
}

// Splits players into rows that fill the screen, keeping each chart close to a readable shape.
export function tickerRows(count: number, width: number, height: number) {
  if (count < 1) return [];
  let best = { score: Infinity, rows: 1 };
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns),
      score =
        Math.abs(Math.log(width / columns / (height / rows) / 1.8)) + (count % columns ? 0.5 : 0);
    if (score < best.score) best = { score, rows };
  }
  return Array.from(
    { length: best.rows },
    (_, i) => Math.floor(count / best.rows) + (i < count % best.rows ? 1 : 0),
  );
}
