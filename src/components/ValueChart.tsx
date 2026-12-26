import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import {
  areaPaths,
  baselinePath,
  dateTicks,
  linePaths,
  summarize,
  tickLabel,
  toPoints,
  valueDomain,
  valued,
  valueTicks,
  type HistoryPoint,
} from '../chart-math';
import { gainClass, signedUsd, usd, when } from '../format';
import { settings } from '../settings';

// Portfolio value over time. Full: keyboard, legend and table. Compact: for cards, where the whole chart is a link.
export function ValueChart({
  history,
  name,
  size = 'full',
  since = null,
  children,
}: {
  history: HistoryPoint[];
  name: string;
  size?: 'full' | 'compact';
  since?: string | null;
  children?: ReactNode;
}) {
  const compact = size === 'compact',
    plot = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 }),
    [hover, setHover] = useState<number | null>(null),
    [table, setTable] = useState(false);
  const points = useMemo(() => toPoints(history, Number(settings.stake)), [history]),
    known = useMemo(() => valued(points), [points]);
  // Draw at the real pixel size so text and strokes never scale.
  useLayoutEffect(() => {
    const el = plot.current;
    if (!el) return;
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight }),
      observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [known.length > 0]);
  const chart = useMemo(() => {
    const { w, h } = box;
    if (!known.length || !w || !h) return null;
    const domain = valueDomain(points, compact || !since),
      char = compact ? 6.4 : 7;
    const ticks = valueTicks(
        domain.lo,
        domain.hi,
        Math.max(2, Math.floor(h / (compact ? 48 : 62))),
      ),
      labels = ticks.map((v) => tickLabel(v, ticks));
    const left = Math.ceil(Math.max(0, ...labels.map((l) => l.length)) * char) + 10,
      right = w - 10,
      top = 10,
      bottom = h - (compact ? 20 : 28);
    // The point before the window is drawn at its left edge.
    const end = points.at(-1)!.t,
      start = Math.min(end, Math.max(points[0].t, since ? Date.parse(since) : 0));
    const x = (t: number) =>
      end === start
        ? (left + right) / 2
        : left + ((right - left) * Math.max(0, t - start)) / (end - start);
    const y = (v: number) => top + (bottom - top) * (1 - (v - domain.lo) / (domain.hi - domain.lo));
    const dates = (
      end === start
        ? [{ t: end, label: when(end) }]
        : dateTicks(
            start,
            end,
            Math.floor((right - left) / (compact || w < 600 ? 64 : 96)),
            settings.competition.timezone,
          )
    ).filter(
      (d) => x(d.t) + (d.label.length * char) / 2 <= w && x(d.t) - (d.label.length * char) / 2 >= 0,
    );
    return {
      x,
      y,
      left,
      right,
      top,
      bottom,
      ticks,
      labels,
      dates,
      domain,
      ...linePaths(points, x, y),
      base: domain.baseline ? baselinePath(points, x, y) : '',
      area: areaPaths(points, x, y, domain.baseline ? null : bottom),
    };
  }, [points, known, box, since, compact]);
  if (!known.length)
    return (
      <div className={`value-chart ${size} chart-empty`}>
        {points.length
          ? 'Waiting for a first price.'
          : 'The chart starts with the first valuation.'}
      </div>
    );

  const last = known.at(-1)!,
    h = hover === null ? null : known[Math.min(hover, known.length - 1)],
    sum = summarize(points);
  function move(e: PointerEvent) {
    if (!chart || !plot.current || (compact && e.pointerType === 'touch')) return;
    const px = e.clientX - plot.current.getBoundingClientRect().left;
    let best = 0,
      distance = Infinity;
    known.forEach((p, i) => {
      const d = Math.abs(chart.x(p.t) - px);
      if (d < distance) {
        distance = d;
        best = i;
      }
    });
    setHover(best);
  }
  function key(e: KeyboardEvent) {
    const end = known.length - 1,
      step = e.shiftKey ? 10 : 1;
    const to = {
      ArrowLeft: Math.max(0, (hover ?? end + 1) - step),
      ArrowRight: Math.min(end, (hover ?? end) + step),
      Home: 0,
      End: end,
    }[e.key];
    if (to !== undefined) {
      e.preventDefault();
      setHover(to);
    } else if (e.key === 'Escape') setHover(null);
  }
  const description = `${name}'s portfolio value, ${when(known[0].t)} to ${when(last.t)}. ${sum.value === null ? 'Waiting for a price.' : `Now ${usd(sum.value)}, ${signedUsd(sum.gain!)} on ${usd(sum.paidIn!)} put in.`}`;
  const stale = known.some((p) => p.stale),
    rows = table
      ? known
          .filter((_, i) => (known.length - 1 - i) % Math.ceil(known.length / 120) === 0)
          .reverse()
      : [];
  return (
    <div className={`value-chart ${size}`}>
      {!compact && (
        <ul className="chart-key">
          <li>
            <i className="key-value" />
            Portfolio value
          </li>
          <li>
            <i className="key-paid" />
            Money put in <b>{usd(last.paidIn)}</b>
            {chart &&
              !chart.domain.baseline &&
              ` (${last.paidIn < last.value ? 'below' : 'above'} this view)`}
          </li>
          {stale && (
            <li>
              <i className="key-stale" />
              Last available prices
            </li>
          )}
          {known.length < points.length && <li>Gaps: no price available</li>}
        </ul>
      )}
      <div
        className="plot"
        ref={plot}
        {...(compact
          ? {}
          : {
              tabIndex: 0,
              role: 'group',
              'aria-label': `${description} Use the left and right arrow keys to read values.`,
              onKeyDown: key,
              onBlur: () => setHover(null),
            })}
        onPointerDown={move}
        onPointerMove={move}
        onPointerLeave={() => setHover(null)}
        onPointerCancel={() => setHover(null)}
      >
        {chart && (
          <svg
            width={box.w}
            height={box.h}
            {...(compact ? { role: 'img', 'aria-label': description } : { 'aria-hidden': true })}
          >
            {chart.ticks.map((v, i) => (
              <g key={v}>
                <path
                  className="grid"
                  d={`M${chart.left} ${Math.round(chart.y(v)) + 0.5}H${chart.right}`}
                />
                <text x={chart.left - 8} y={chart.y(v) + 4} textAnchor="end">
                  {chart.labels[i]}
                </text>
              </g>
            ))}
            {chart.dates.map((d) => (
              <text key={d.t} x={chart.x(d.t)} y={box.h - (compact ? 4 : 7)} textAnchor="middle">
                {d.label}
              </text>
            ))}
            <path className="area" d={chart.area.gain} />
            <path className="area loss" d={chart.area.loss} />
            <path className="paid" d={chart.base} />
            <path className="line stale" d={chart.dashed} />
            <path className="line" d={chart.solid} />
            {h && (
              <path
                className="crosshair"
                d={`M${chart.x(h.t).toFixed(1)} ${chart.top}V${chart.bottom}`}
              />
            )}
            <circle
              className={points.at(-1)!.value === null ? 'dot past' : 'dot'}
              cx={chart.x(last.t)}
              cy={chart.y(last.value)}
              r="4"
            />
            {h && <circle className="dot picked" cx={chart.x(h.t)} cy={chart.y(h.value)} r="5" />}
          </svg>
        )}
        {chart && h && (
          <div
            className={`chart-tip ${chart.x(h.t) > box.w / 2 ? 'before' : ''}`}
            style={{ left: chart.x(h.t) }}
            role="status"
          >
            <b>{usd(h.value)}</b>
            {!compact && (
              <span>
                <em className={gainClass(h.profit ?? h.value - h.paidIn)}>
                  {signedUsd(h.profit ?? h.value - h.paidIn)}
                </em>{' '}
                on {usd(h.paidIn)} put in
              </span>
            )}
            <span>{when(h.t)}</span>
            {h.stale && <span>Last available prices</span>}
          </div>
        )}
      </div>
      {!compact && (
        <>
          <div className="chart-foot">
            {children}
            <button
              className="quiet table-toggle"
              aria-expanded={table}
              onClick={() => setTable(!table)}
            >
              {table ? 'Hide table' : 'Show as table'}
            </button>
          </div>
          {table && (
            <div className="table-wrap chart-table">
              <table>
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Value</th>
                    <th>Money put in</th>
                    <th>Gain or loss</th>
                    <th>Prices</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((p) => (
                    <tr key={p.t}>
                      <td>{when(p.t)}</td>
                      <td>{usd(p.value)}</td>
                      <td>{usd(p.paidIn)}</td>
                      <td className={gainClass(p.profit ?? p.value - p.paidIn)}>
                        {signedUsd(p.profit ?? p.value - p.paidIn)}
                      </td>
                      <td>{p.stale ? 'Last available' : 'Current'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
// One key for a whole grid of compact charts.
export function ChartKey() {
  return (
    <ul className="chart-key">
      <li>
        <i className="key-value" />
        Portfolio value
      </li>
      <li>
        <i className="key-paid" />
        Money put in
      </li>
    </ul>
  );
}
