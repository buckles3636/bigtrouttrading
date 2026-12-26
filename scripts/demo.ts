// Fills an empty database with a fictional competition. Every player, company, contract and price is invented.
// Usage: npm run migrate && npm run demo
import { pathToFileURL } from 'node:url';
import Decimal from 'decimal.js';
import {
  calculate,
  eventSchema,
  lastSessionOpen,
  marketOpen,
  type Entry,
  type Event,
  type Instrument,
  type Quote,
} from '../server/ledger.ts';
import { config } from '../server/config.ts';
import { normalizeName } from '../server/names.ts';
import { rulesVersion } from '../server/rules.ts';

const MIN = 60000,
  HOUR = 60 * MIN,
  DAY = 24 * HOUR,
  DAYS = 88,
  STEP = 10 * MIN;
type Asset = {
  instrument: Omit<Instrument, 'multiplier' | 'currency'> & { multiplier?: string };
  path: [number, number][];
  vol: number;
  decimals: number;
  // Fractions of the competition: when the feed starts, when it freezes, when the contract settles.
  from?: number;
  frozen?: [number, number];
  settle?: [number, 0 | 1];
};
type Trade = {
  at: number;
  asset: string;
  spend?: number;
  contracts?: number;
  sell?: number;
  leverage?: string;
  note?: string;
};
type Player = { name: string; joined: number; trades: Trade[] };

const stock = (
  id: string,
  label: string,
  path: [number, number][],
  vol = 0.018,
  kind: 'stock' | 'etf' = 'stock',
): Asset => ({
  instrument: {
    id: `${kind}:alpaca:DEMO.${id}`,
    label,
    kind,
    provider: 'alpaca',
    providerId: `DEMO.${id}`,
  },
  path,
  vol,
  decimals: 2,
});
const coin = (
  id: string,
  label: string,
  path: [number, number][],
  vol: number,
  decimals: number,
  extra: Partial<Asset> = {},
): Asset => ({
  instrument: {
    id: `crypto:manual:DEMO-${id}`,
    label,
    kind: 'crypto',
    provider: 'manual',
    providerId: '',
  },
  path,
  vol,
  decimals,
  ...extra,
});
const contract = (
  id: string,
  label: string,
  outcome: 'yes' | 'no',
  path: [number, number][],
  extra: Partial<Asset> = {},
): Asset => ({
  instrument: {
    id: `kalshi:DEMO-${id}:${outcome}`,
    label,
    kind: 'prediction',
    provider: 'kalshi',
    providerId: `DEMO-${id}`,
    outcome,
  },
  path,
  vol: 0.05,
  decimals: 2,
  ...extra,
});

// Paths are [fraction of the competition, price]; seeded noise fills in between.
// DEMO ids exist on no feed, so a running worker can never replace these prices with real ones.
function assets(expiry: string): Record<string, Asset> {
  const option = (
    id: string,
    label: string,
    strike: string,
    optionType: 'call' | 'put',
    path: [number, number][],
    vol: number,
  ): Asset => ({
    instrument: {
      id: `option:manual:DEMO-${id}`,
      label: `${label} ${expiry} ${strike} ${optionType}`,
      kind: 'option',
      provider: 'alpaca',
      multiplier: '100',
      expiry,
      strike,
      optionType,
      providerId: `${id}${expiry.slice(2).replaceAll('-', '')}${optionType === 'call' ? 'C' : 'P'}${new Decimal(strike).mul(1000).toFixed().padStart(8, '0')}`,
    },
    path,
    vol,
    decimals: 2,
  });
  return {
    RFFL: stock('RFFL', 'Riffle Robotics (RFFL)', [
      [0, 41],
      [0.18, 44.5],
      [0.34, 42.2],
      [0.52, 51],
      [0.7, 57.5],
      [0.84, 54],
      [1, 63.2],
    ]),
    CDDS: stock(
      'CDDS',
      'Caddis Semiconductor (CDDS)',
      [
        [0, 118],
        [0.2, 127],
        [0.42, 121],
        [0.6, 139],
        [0.8, 133],
        [1, 149],
      ],
      0.02,
    ),
    EDLN: stock(
      'EDLN',
      'Eddyline Energy (EDLN)',
      [
        [0, 29],
        [0.25, 26.4],
        [0.5, 22.1],
        [0.72, 19.6],
        [0.88, 17.2],
        [1, 18.1],
      ],
      0.02,
    ),
    HDWR: stock(
      'HDWR',
      'Headwater 500 ETF (HDWR)',
      [
        [0, 212],
        [0.22, 216],
        [0.38, 209],
        [0.62, 221],
        [0.82, 225],
        [1, 231],
      ],
      0.007,
      'etf',
    ),
    CALL: option(
      'RFFLD',
      'RFFL',
      '55',
      'call',
      [
        [0, 0.5],
        [0.3, 0.44],
        [0.42, 0.38],
        [0.56, 0.95],
        [0.7, 1.62],
        [0.84, 1.18],
        [1, 1.94],
      ],
      0.07,
    ),
    PUT: option(
      'HDWRD',
      'HDWR',
      '205',
      'put',
      [
        [0, 0.9],
        [0.12, 0.86],
        [0.2, 1.05],
        [0.3, 0.42],
        [0.37, 0.06],
        [1, 0.01],
      ],
      0.06,
    ),
    BTC: coin(
      'BTC',
      'Bitcoin (BTC)',
      [
        [0, 61200],
        [0.15, 66800],
        [0.33, 63100],
        [0.5, 71900],
        [0.68, 79400],
        [0.85, 74800],
        [1, 81600],
      ],
      0.022,
      2,
    ),
    SILT: coin(
      'SILT',
      'Silt (SILT)',
      [
        [0, 0.41],
        [0.24, 0.52],
        [0.45, 0.47],
        [0.63, 0.66],
        [0.82, 0.61],
        [1, 0.72],
      ],
      0.045,
      4,
      { frozen: [0.7, 0.725] },
    ),
    MOSS: coin(
      'MOSS',
      'Mossback (MOSS)',
      [
        [0, 0.021],
        [0.44, 0.021],
        [0.6, 0.0168],
        [0.78, 0.0192],
        [1, 0.0174],
      ],
      0.05,
      5,
      { from: 0.468 },
    ),
    ETH: {
      instrument: {
        id: 'perp:coinbase_futures:DEMO-ETH-PERP',
        label: 'Ether perp (ETH)',
        kind: 'perp',
        provider: 'coinbase_futures',
        providerId: 'DEMO-ETH-PERP',
        multiplier: '0.1',
      },
      path: [
        [0, 2510],
        [0.16, 2440],
        [0.32, 2690],
        [0.5, 2610],
        [0.66, 2920],
        [0.8, 2860],
        [1, 3090],
      ],
      vol: 0.024,
      decimals: 2,
    },
    FREEZE: contract(
      'LAKE-FREEZE',
      'Summit Lake freezes over before New Year',
      'yes',
      [
        [0, 0.44],
        [0.3, 0.52],
        [0.5, 0.61],
        [0.62, 0.86],
        [1, 0.9],
      ],
      { settle: [0.66, 1] },
    ),
    DERBY: contract(
      'PADDLE-DERBY',
      'Northshore wins the paddle derby',
      'yes',
      [
        [0, 0.4],
        [0.35, 0.38],
        [0.44, 0.3],
        [1, 0.2],
      ],
      { settle: [0.48, 0] },
    ),
    RATES: contract('RATE-HOLD', 'Rates stay on hold at the next meeting', 'no', [
      [0, 0.35],
      [0.5, 0.39],
      [0.75, 0.48],
      [1, 0.63],
    ]),
  };
}
const players: Player[] = [
  {
    name: 'Odessa Quill',
    joined: 0,
    trades: [
      { at: 0.015, asset: 'RFFL', spend: 42 },
      { at: 0.4, asset: 'CALL', contracts: 1, note: 'Small premium, plenty of time left.' },
      { at: 0.71, asset: 'CDDS', spend: 14 },
      { at: 0.86, asset: 'RFFL', sell: 0.35 },
    ],
  },
  {
    name: 'Marlow Finch',
    joined: 0.004,
    trades: [
      { at: 0.05, asset: 'HDWR', spend: 30 },
      { at: 0.17, asset: 'ETH', contracts: 1, leverage: '5' },
      { at: 0.36, asset: 'ETH', sell: 1 },
      { at: 0.53, asset: 'ETH', contracts: 2, leverage: '8' },
      { at: 0.79, asset: 'ETH', sell: 0.5 },
    ],
  },
  {
    name: 'Juniper Vance',
    joined: 0.002,
    trades: [
      { at: 0.02, asset: 'BTC', spend: 48 },
      { at: 0.26, asset: 'SILT', spend: 34 },
      { at: 0.64, asset: 'SILT', sell: 0.3 },
    ],
  },
  {
    name: 'Bram Tolliver',
    joined: 0.01,
    trades: [
      { at: 0.03, asset: 'FREEZE', spend: 27 },
      { at: 0.08, asset: 'DERBY', spend: 12 },
      { at: 0.52, asset: 'RATES', spend: 24 },
      { at: 0.7, asset: 'CDDS', spend: 30 },
    ],
  },
  {
    name: 'Ines Calloway',
    joined: 0.006,
    trades: [
      { at: 0.02, asset: 'HDWR', spend: 55 },
      { at: 0.45, asset: 'CDDS', spend: 25 },
    ],
  },
  {
    name: 'Wren Halloran',
    joined: 0.03,
    trades: [
      { at: 0.06, asset: 'BTC', spend: 38 },
      { at: 0.44, asset: 'MOSS', spend: 26, note: 'New listing. Waiting on a first price.' },
      { at: 0.83, asset: 'BTC', sell: 0.5 },
    ],
  },
  {
    name: 'Rufus Eddy',
    joined: 0.008,
    trades: [
      { at: 0.04, asset: 'EDLN', spend: 72 },
      { at: 0.55, asset: 'EDLN', spend: 18, note: 'Averaging down.' },
    ],
  },
  {
    name: 'Cormac Lindqvist',
    joined: 0.012,
    trades: [
      { at: 0.13, asset: 'PUT', contracts: 1, note: 'All in on a pullback.' },
      { at: 0.42, asset: 'RFFL', spend: 52 },
      { at: 0.6, asset: 'BTC', spend: 25 },
    ],
  },
];

function random(seed: string) {
  let a = 0;
  for (const c of seed) a = Math.imul(a ^ c.charCodeAt(0), 2654435761) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function uuid(next: () => number) {
  const h = Array.from({ length: 32 }, (_, i) =>
    i === 12
      ? '4'
      : i === 16
        ? '89ab'[Math.floor(next() * 4)]
        : Math.floor(next() * 16).toString(16),
  ).join('');
  return h.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}
// Log-price random walk pinned to every waypoint, so noise never changes the story.
function walk(asset: Asset, seed: string) {
  const next = random(seed),
    size = (DAYS * DAY) / STEP,
    out = new Float64Array(size + 1),
    sd = asset.vol * Math.sqrt(STEP / DAY);
  for (let k = 1; k < asset.path.length; k++) {
    const [f0, p0] = asset.path[k - 1],
      [f1, p1] = asset.path[k],
      a = Math.round(f0 * size),
      b = Math.round(f1 * size),
      noise = [0];
    for (let i = a + 1; i <= b; i++)
      noise.push(
        noise.at(-1)! + sd * Math.sqrt(-2 * Math.log(1 - next())) * Math.cos(2 * Math.PI * next()),
      );
    for (let i = a; i <= b; i++) {
      const f = (i - a) / (b - a);
      out[i] = Math.exp(
        Math.log(p0) + (Math.log(p1) - Math.log(p0)) * f + noise[i - a] - noise.at(-1)! * f,
      );
    }
  }
  return out;
}

export type Demo = {
  users: { id: string; name: string; key: string; at: string }[];
  events: (Event & { requestId: string })[];
  quotes: (Quote & { instrumentId: string })[];
  snapshots: {
    userId: string;
    at: string;
    equity: string | null;
    profit: string | null;
    stale: boolean;
  }[];
};
export function buildDemo(now = Date.now()): Demo {
  now = Math.floor(now / 1000) * 1000;
  const start = now - DAYS * DAY,
    at = (f: number) => start + f * DAYS * DAY,
    next = random('big trout demo');
  const book = assets(new Date(now + 45 * DAY).toISOString().slice(0, 10)),
    walks = Object.fromEntries(Object.entries(book).map(([k, a]) => [k, walk(a, k)]));
  const isStock = (a: Asset) => ['stock', 'etf', 'option'].includes(a.instrument.kind);
  // Closed markets keep the closing price.
  const sessions = new Map<number, number>();
  const session = (t: number) => {
    let s = sessions.get(t);
    if (s === undefined) {
      s = marketOpen(t) ? t : Math.min(t, lastSessionOpen(t) + 6.5 * HOUR);
      sessions.set(t, s);
    }
    return s;
  };
  function quote(key: string, t: number): Quote | undefined {
    const a = book[key];
    if (a.from && t < at(a.from)) return;
    if (a.settle && t >= at(a.settle[0]))
      return {
        price: String(a.settle[1]),
        asOf: new Date(at(a.settle[0])).toISOString(),
        source: 'Kalshi settlement',
        quality: 'market',
      };
    if (a.frozen && t > at(a.frozen[0]) && t < at(a.frozen[1])) t = at(a.frozen[0]);
    if (isStock(a)) t = session(t);
    const x = Math.max(0, (t - start) / STEP),
      i = Math.min(Math.floor(x), walks[key].length - 2),
      raw = walks[key][i] + (walks[key][i + 1] - walks[key][i]) * (x - i);
    const price = a.instrument.kind === 'prediction' ? Math.min(0.98, Math.max(0.02, raw)) : raw;
    return {
      price: price.toFixed(a.decimals),
      asOf: new Date(t).toISOString(),
      source: 'Demo price',
      quality: 'market',
    };
  }
  const clock = (t: number, a: Asset) => {
    if (isStock(a)) while (!marketOpen(t)) t += STEP;
    return t;
  };
  const demo: Demo = { users: [], events: [], quotes: [], snapshots: [] };
  const times: number[] = [];
  for (
    let t = start;
    t < now;
    t += now - t > 8 * DAY ? 30 * MIN : now - t > 30 * HOUR ? 10 * MIN : 4 * MIN
  )
    times.push(t);
  times.push(now);

  for (const player of players) {
    const userId = uuid(next),
      name = normalizeName(player.name),
      joined = at(player.joined) + 7 * MIN,
      own: Event[] = [];
    demo.users.push({ id: userId, ...name, at: new Date(joined).toISOString() });
    const publish = (t: number, data: unknown) => {
      const e = {
        id: uuid(next),
        requestId: uuid(next),
        userId,
        publishedAt: new Date(t).toISOString(),
        data: eventSchema.parse(data) as Entry,
      };
      own.push(e);
      demo.events.push(e);
    };
    const held = new Set<string>();
    // A closing price stays current until the next session; stamping it with t skips a slow time zone check per valuation.
    const value = (t: number) =>
      calculate(
        own,
        config.terms,
        Object.fromEntries(
          [...held].flatMap((k) => {
            const q = quote(k, t);
            return q
              ? [
                  [
                    book[k].instrument.id,
                    isStock(book[k]) ? { ...q, asOf: new Date(t).toISOString() } : q,
                  ],
                ]
              : [];
          }),
        ),
        t,
      );
    const record = (t: number) => {
      let p = value(t);
      if (p.rebuyRequired) {
        publish(t, {
          type: 'rebuy',
          amount: p.rebuyAmount,
          note: `Automatic rebuy: total competition value $${p.prizeValue} fell below $${config.terms.rebuyBelow}; cash added to restore $${config.terms.stake}.`,
        });
        p = value(t);
      }
      demo.snapshots.push({
        userId,
        at: new Date(t).toISOString(),
        equity: p.equity,
        profit: p.profit,
        stale: p.holdings.some((h) => h.stale),
      });
    };
    const trades = player.trades.map((t) => ({
      ...t,
      time: clock(at(t.at) + Math.floor(next() * 50) * MIN, book[t.asset]),
    }));
    const trade = ({
      time,
      asset,
      spend,
      contracts,
      sell,
      leverage,
      note,
    }: (typeof trades)[number]) => {
      const { instrument } = book[asset],
        listed = quote(asset, time)?.price ?? String(book[asset].path[0][1]);
      const whole =
        instrument.kind === 'prediction' ||
        instrument.kind === 'perp' ||
        instrument.kind === 'option';
      let quantity: Decimal;
      if (sell) {
        const open = new Decimal(
          value(time).holdings.find((h) => h.instrument.id === instrument.id)!.quantity,
        ).mul(sell);
        quantity = (whole ? open.round() : open.toDP(4)).neg();
      } else
        quantity = contracts
          ? new Decimal(contracts)
          : new Decimal(spend!)
              .div(listed)
              .toDP(whole ? 0 : instrument.kind === 'crypto' ? 6 : 4, Decimal.ROUND_DOWN);
      held.add(asset);
      publish(time, {
        type: 'trade',
        instrument,
        quantity: quantity.toFixed(),
        price: listed,
        fee: instrument.kind === 'perp' ? '0.35' : '0',
        ...(leverage ? { leverage } : {}),
        platform:
          instrument.kind === 'prediction'
            ? 'Kalshi'
            : instrument.kind === 'crypto' || instrument.kind === 'perp'
              ? 'Coinbase'
              : 'Fidelity',
        executedAt: new Date(time).toISOString(),
        note: note ?? '',
      });
      record(time);
    };
    publish(joined, { type: 'initial', amount: config.terms.stake, note: 'Demo starting balance' });
    record(joined);
    for (const t of times) {
      if (t <= joined) continue;
      while (trades.length && trades[0].time <= t) trade(trades.shift()!);
      record(t);
    }
  }
  for (const key of Object.keys(book)) {
    let last = '';
    for (const t of [...times.filter((_, i) => i % 12 === 0), now]) {
      const q = quote(key, t);
      if (q && q.asOf !== last) {
        last = q.asOf;
        demo.quotes.push({ instrumentId: book[key].instrument.id, ...q });
      }
    }
  }
  demo.events.sort((a, b) => Date.parse(a.publishedAt) - Date.parse(b.publishedAt));
  return demo;
}

async function main() {
  const { db } = await import('../server/db.ts'),
    c = await db.connect();
  try {
    await c.query('BEGIN');
    // Slow hosts need longer than the server's limit to insert the history.
    await c.query('SET LOCAL statement_timeout=0');
    await c.query('SELECT pg_advisory_xact_lock(20260929)');
    if (!(await c.query("SELECT to_regclass('users') AS t")).rows[0].t)
      throw new Error('Run "npm run migrate" first.');
    await c.query('LOCK TABLE users IN EXCLUSIVE MODE');
    if ((await c.query("SELECT 1 FROM users WHERE role<>'admin' LIMIT 1")).rowCount) {
      if (process.argv.includes('--if-empty')) {
        console.log('This database already has players, so no demo data was added.');
        await c.query('ROLLBACK');
        return;
      }
      throw new Error('Refusing to add demo data: this database already has users.');
    }
    const demo = buildDemo(),
      insert = (sql: string, rows: unknown[]) => c.query(sql, [JSON.stringify(rows)]);
    await insert(
      `INSERT INTO users(id,name,name_key,created_at,rules_version,rules_accepted_at) SELECT id,name,key,at,'${rulesVersion}',at FROM jsonb_to_recordset($1) AS x(id uuid,name text,key text,at timestamptz)`,
      demo.users,
    );
    await insert(
      'INSERT INTO rule_acceptances(user_id,version,accepted_at) SELECT id,rules_version,rules_accepted_at FROM users WHERE $1::jsonb IS NOT NULL',
      [],
    );
    await insert(
      'INSERT INTO events(id,user_id,request_id,data,published_at) SELECT id,"userId","requestId",data,"publishedAt" FROM jsonb_to_recordset($1) AS x(id uuid,"userId" uuid,"requestId" uuid,data jsonb,"publishedAt" timestamptz)',
      demo.events,
    );
    await insert(
      'INSERT INTO quotes(instrument_id,price,as_of,source,quality,received_at) SELECT "instrumentId",price,"asOf",source,quality,"asOf" FROM jsonb_to_recordset($1) AS x("instrumentId" text,price numeric,"asOf" timestamptz,source text,quality text)',
      demo.quotes,
    );
    await insert(
      'INSERT INTO snapshots(user_id,at,equity,profit,stale) SELECT "userId",at,equity,profit,stale FROM jsonb_to_recordset($1) AS x("userId" uuid,at timestamptz,equity numeric,profit numeric,stale boolean)',
      demo.snapshots,
    );
    await c.query('COMMIT');
    console.log(
      `Demo ready: ${demo.users.length} invented players, ${demo.events.length} events, ${demo.snapshots.length} valuations. All prices are fictional.`,
    );
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
    await db.end();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main().catch((e) => {
    console.error((e as Error).message);
    process.exitCode = 1;
  });
