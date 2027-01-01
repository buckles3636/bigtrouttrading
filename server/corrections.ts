// Admin corrections. The ledger stays append-only: removing an entry voids it, changing one voids it and
// adds a replacement in the same place, so replaying the ledger gives the corrected history.
import { createHash, randomUUID } from 'node:crypto';
import Decimal from 'decimal.js';
import type pg from 'pg';
import { z } from 'zod';
import { canonicalLegs } from '../shared/instruments.ts';
import { groupEvents } from './board.ts';
import { config } from './config.ts';
import { db, events, quotes, transaction } from './db.ts';
import {
  checkInstrument,
  checkTime,
  checkTrade,
  insertSnapshot,
  lockLedger,
  sameJson,
} from './entries.ts';
import { HttpError } from './http-error.ts';
import {
  calculate,
  eventSchema,
  instrumentKey,
  isPlayer,
  type Entry,
  type Event,
  type Quote,
} from './ledger.ts';
import { checkLeverageLimit } from './leverage-rule.ts';
import { automaticRebuy } from './rebuy.ts';

const reason = z.string().trim().min(3, 'Give a reason').max(300);
export const correctionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('create'),
    userId: z.uuid(),
    data: eventSchema,
    /** When it happened. Trades use their execution time instead. */
    at: z.string().datetime({ offset: true }).optional(),
    reason,
    overrideLeverage: z.boolean().default(false),
  }),
  z.object({
    action: z.literal('edit'),
    entryId: z.uuid(),
    data: eventSchema,
    reason,
    overrideLeverage: z.boolean().default(false),
  }),
  z.object({ action: z.literal('delete'), entryId: z.uuid(), reason }),
]);
export type Correction = z.infer<typeof correctionSchema>;

type Standing = { value: string | null; profit: string | null; rank: number | null };
export type Effect = {
  before: Standing;
  after: Standing;
  /** Amount of the automatic rebuy this sets off, if any. */
  rebuy: string | null;
  warnings: string[];
  /** Why the leverage check refuses this, if it does. */
  leverage: string | null;
};
type Portfolio = ReturnType<typeof calculate>;

/** Changes with every new, removed or replaced entry of the player. */
const versionOf = (own: Event[]) =>
  createHash('sha256')
    .update(JSON.stringify(own.map((e) => [e.id, !!e.voidedAt])))
    .digest('hex')
    .slice(0, 16);

const hasEnded = () => Date.now() >= Date.parse(config.schedule.end);
const dollars = (value: string) => new Decimal(value).toFixed(2).replace(/^(-?)/, '$1$$');

async function original(entryId: string) {
  const found = await db.query<{ userId: string; data: Entry }>(
    'SELECT user_id AS "userId",data FROM events WHERE id=$1',
    [entryId],
  );
  if (!found.rowCount) throw new HttpError(404, 'Entry not found');
  return found.rows[0];
}

/** Refuses what no ledger state could make right, before any lock is taken. */
async function checkRequest(change: Correction) {
  const target = change.action === 'create' ? null : await original(change.entryId);
  const userId = target?.userId ?? (change as Extract<Correction, { action: 'create' }>).userId;
  if (target?.data.type === 'initial')
    throw new HttpError(403, 'The starting stake cannot be changed or removed');
  if (change.action !== 'delete') {
    const { data } = change;
    if (data.type === 'initial')
      throw new HttpError(403, 'The starting stake is recorded when a player joins');
    if (target && target.data.type !== data.type)
      throw new HttpError(400, 'Remove this entry and add a new one to change its type');
    if (data.type === 'trade') {
      let knownInstrument =
        target?.data.type === 'trade' &&
        instrumentKey(target.data.instrument) === instrumentKey(data.instrument);
      // Allow editing a whole-line buy's price (which updates stakeBack + ID) or adding a closing sale
      // for a leg-based position already in this player's ledger, even after contracts decide.
      if (!knownInstrument && data.instrument.legs?.length) {
        const legSig = JSON.stringify(canonicalLegs(data.instrument.legs));
        if (
          target?.data.type === 'trade' &&
          target.data.instrument.legs?.length &&
          JSON.stringify(canonicalLegs(target.data.instrument.legs)) === legSig
        ) {
          knownInstrument = true;
        } else if (change.action === 'create') {
          const own = await events(db, userId);
          knownInstrument = own.some(
            (e) =>
              !e.voidedAt && e.data.type === 'trade' && e.data.instrument.id === data.instrument.id,
          );
        }
      }
      await checkTrade(data, { knownInstrument });
    } else if (change.action === 'create') {
      if (!change.at) throw new HttpError(400, 'Enter when this happened');
      checkTime(change.at);
    }
  }
  return userId;
}

function standing(userId: string, all: Event[], marks: Record<string, Quote>, own?: Portfolio) {
  const portfolios = new Map<string, Portfolio>();
  for (const [id, list] of groupEvents(all))
    if (isPlayer(list))
      portfolios.set(id, id === userId && own ? own : calculate(list, config.terms, marks));
  const { equity, profit } = portfolios.get(userId)!;
  const ahead = [...portfolios.values()].filter(
    (p) => p.profit !== null && profit !== null && new Decimal(p.profit).gt(profit),
  );
  return { value: equity, profit, rank: profit === null ? null : ahead.length + 1 };
}

/** The prices that were known at a past moment, for checks that apply to that moment. */
async function quotesAt(client: pg.PoolClient, own: Event[], at: string) {
  const ids = [
    ...new Set(own.flatMap((e) => (e.data.type === 'trade' ? [e.data.instrument.id] : []))),
  ];
  const rows = (
    await client.query(
      `SELECT q.* FROM unnest($1::text[]) i CROSS JOIN LATERAL (
        SELECT instrument_id,price::text,as_of,source,quality FROM quotes WHERE instrument_id=i AND received_at<=$2 ORDER BY as_of DESC,id DESC LIMIT 1) q`,
      [ids, at],
    )
  ).rows;
  return Object.fromEntries(
    rows.map((q): [string, Quote] => [
      q.instrument_id,
      { price: q.price, asOf: q.as_of.toISOString(), source: q.source, quality: q.quality },
    ]),
  );
}

/** Adds the entry and returns the exact time it takes in the replay order. */
async function insertEntry(
  client: pg.PoolClient,
  row: {
    id: string;
    userId: string;
    requestId: string;
    data: Entry;
    adminId: string;
    reason: string;
  },
  position: { replaces: string } | { at: string },
) {
  // A new entry goes right after anything already recorded for the same moment, and never before the stake.
  const at =
    'replaces' in position
      ? '(SELECT published_at FROM events WHERE id=$7)'
      : `(WITH moment AS (SELECT GREATEST($7::timestamptz,(SELECT published_at FROM events WHERE user_id=$2 AND data->>'type'='initial' AND voided_at IS NULL)) AS at)
         SELECT COALESCE((SELECT max(e.published_at)+interval '1 microsecond' FROM events e WHERE e.user_id=$2 AND e.published_at>=m.at AND e.published_at<m.at+interval '1 millisecond'),m.at) FROM moment m)`;
  const inserted = await client.query<{ published: string }>(
    `INSERT INTO events(id,user_id,request_id,data,created_by,created_reason,recorded_at,published_at,replaces)
     VALUES($1,$2,$3,$4,$5,$6,clock_timestamp(),${at},$8) RETURNING published_at::text AS published`,
    [
      row.id,
      row.userId,
      row.requestId,
      row.data,
      row.adminId,
      row.reason,
      'replaces' in position ? position.replaces : position.at,
      'replaces' in position ? position.replaces : null,
    ],
  );
  return inserted.rows[0].published;
}

function warningsFor(
  before: Portfolio,
  after: Portfolio,
  own: Event[],
  publishedAt: string,
  firstPrice: Date | null | undefined,
) {
  const warnings: string[] = [];
  const short = (p: Portfolio) =>
    new Set(p.holdings.filter((h) => h.quantity.startsWith('-')).map((h) => h.instrument.id));
  const wasShort = short(before);
  for (const h of after.holdings) {
    const { id, label } = h.instrument;
    if (short(after).has(id) && !wasShort.has(id))
      warnings.push(`This leaves the player short ${h.quantity.slice(1)} of ${label}.`);
    if (!h.quote)
      warnings.push(
        hasEnded()
          ? `${label} has no price, so the value stays unknown until you record one under Prices.`
          : `${label} has no price yet, so the value is unknown until the next price update.`,
      );
    else if (h.stale)
      warnings.push(
        `${label} is valued at its last known price, from ${h.quote.asOf.slice(0, 16).replace('T', ' ')} UTC.`,
      );
  }
  if (
    firstPrice !== undefined &&
    (!firstPrice || firstPrice.getTime() > Date.parse(publishedAt) + 3600000)
  )
    warnings.push(
      'There are no stored prices from back then, so the chart shows a gap until the first one.',
    );
  if (Number(after.uncommittedCash) < 0 && Number(before.uncommittedCash) >= 0)
    warnings.push(`Cash drops below zero, to ${dollars(after.uncommittedCash)}.`);
  const later = own.filter(
    (e) =>
      e.data.type === 'rebuy' && !e.voidedAt && Date.parse(e.publishedAt) > Date.parse(publishedAt),
  ).length;
  if (later)
    warnings.push(
      `${later === 1 ? 'A later rebuy was' : `${later} later rebuys were`} worked out from the old numbers. Check whether ${later === 1 ? 'it is' : 'they are'} still right.`,
    );
  if (hasEnded()) {
    warnings.push('The competition is over: this changes the final standings.');
    if (after.prizeValue && new Decimal(after.prizeValue).lt(config.terms.rebuyBelow))
      warnings.push(
        `The value is below ${dollars(config.terms.rebuyBelow)}, but no rebuy is added after the end.`,
      );
  }
  return warnings;
}

/**
 * Applies a correction inside the caller's transaction. A preview runs this same code and is rolled back,
 * so it can only differ from the result through a new price in between.
 */
async function apply(
  client: pg.PoolClient,
  adminId: string,
  userId: string,
  requestId: string,
  change: Correction,
  expected: string | null,
): Promise<Effect & { version: string }> {
  await lockLedger(client, userId);
  const earlier = (
    await client.query('SELECT request,details FROM admin_actions WHERE request_id=$1', [requestId])
  ).rows[0];
  if (earlier) {
    if (!(await sameJson(client, earlier.request, change)))
      throw new HttpError(409, 'Request ID already used for a different change');
    return earlier.details;
  }

  const allBefore = await events(client),
    ownBefore = allBefore.filter((e) => e.userId === userId);
  if (!isPlayer(ownBefore)) throw new HttpError(400, 'This account does not take part');
  const target =
    change.action === 'create' ? null : ownBefore.find((e) => e.id === change.entryId)!;
  if (target?.voidedAt)
    throw new HttpError(
      409,
      'This entry was changed or removed since you opened it. Reload the list.',
    );
  const version = versionOf(ownBefore);
  if (expected !== null && expected !== version)
    throw new HttpError(409, "This player's entries changed since the preview. Preview it again.");
  const marksBefore = await quotes(client),
    before = calculate(ownBefore, config.terms, marksBefore);

  if (target)
    await client.query(
      'UPDATE events SET voided_at=clock_timestamp(),void_reason=$2,voided_by=$3 WHERE id=$1',
      [target.id, change.reason, adminId],
    );
  const id = change.action === 'delete' ? null : randomUUID();
  let published: string;
  if (change.action === 'delete')
    published = (
      await client.query('SELECT published_at::text AS published FROM events WHERE id=$1', [
        target!.id,
      ])
    ).rows[0].published;
  else
    published = await insertEntry(
      client,
      { id: id!, userId, requestId, data: change.data, adminId, reason: change.reason },
      change.action === 'edit'
        ? { replaces: change.entryId }
        : { at: change.data.type === 'trade' ? change.data.executedAt : change.at! },
    );

  const all = await events(client),
    own = all.filter((e) => e.userId === userId),
    marks = await quotes(client);
  let leverage: string | null = null,
    firstPrice: Date | null | undefined;
  if (change.action !== 'delete') {
    checkInstrument(
      all.filter((e) => e.id !== id),
      change.data,
    );
    // Judged as it would have been at the time: with the entries before it and the prices known then.
    const earlierEntries = own.slice(
      0,
      own.findIndex((e) => e.id === id),
    );
    try {
      checkLeverageLimit(
        earlierEntries,
        change.data,
        await quotesAt(client, earlierEntries, published),
        Date.parse(published),
      );
    } catch (error) {
      leverage = (error as Error).message;
    }
    if (change.data.type === 'trade')
      firstPrice = (
        await client.query('SELECT min(received_at) AS at FROM quotes WHERE instrument_id=$1', [
          change.data.instrument.id,
        ])
      ).rows[0].at;
  }

  const count = own.length;
  let after: Portfolio, settled: Portfolio;
  try {
    settled = calculate(own, config.terms, marks);
    if (
      change.action !== 'delete' &&
      change.data.type === 'trade' &&
      change.data.instrument.legs?.length
    ) {
      const targetId = change.data.instrument.id;
      const neg = settled.holdings.find(
        (h) => h.instrument.id === targetId && new Decimal(h.quantity).lt(0),
      );
      if (neg) throw new Error('Cannot sell more of a leg-based position than held');
    }
    after = await automaticRebuy(client, userId, own, marks);
  } catch (error) {
    throw new HttpError(
      400,
      `The player's later entries do not allow this: ${(error as Error).message}`,
    );
  }
  const rebuy = own.length > count ? (own.at(-1)!.data as { amount: string }).amount : null;
  // After the end the charts stop at the last recorded valuation, which the rebuild corrects.
  if (!hasEnded()) await insertSnapshot(client, userId, after);
  await client.query('INSERT INTO snapshot_rebuilds(user_id,since) VALUES($1,$2)', [
    userId,
    published,
  ]);

  const effect: Effect = {
    before: standing(userId, allBefore, marksBefore),
    after: standing(userId, all, marks, after),
    rebuy,
    leverage,
    warnings: [
      ...(rebuy ? [`This sets off an automatic rebuy of ${dollars(rebuy)}.`] : []),
      ...warningsFor(before, settled, own.slice(0, count), published, firstPrice),
    ],
  };
  await client.query(
    `INSERT INTO admin_actions(request_id,admin_id,action,user_id,event_id,replacement_id,reason,request,details)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      requestId,
      adminId,
      change.action,
      userId,
      target?.id ?? id,
      target ? id : null,
      change.reason,
      change,
      { ...effect, version },
    ],
  );
  return { ...effect, version };
}

/** What the change would do. Nothing is kept. */
export async function previewCorrection(adminId: string, change: Correction) {
  const userId = await checkRequest(change);
  return transaction((client) => apply(client, adminId, userId, randomUUID(), change, null), {
    discard: true,
  });
}

/** Makes the change. `version` comes from the preview the admin confirmed. */
export async function saveCorrection(
  adminId: string,
  requestId: string,
  version: string,
  change: Correction,
) {
  const userId = await checkRequest(change);
  return transaction(async (client) => {
    const effect = await apply(client, adminId, userId, requestId, change, version);
    if (effect.leverage && !('overrideLeverage' in change && change.overrideLeverage))
      throw new HttpError(400, effect.leverage);
    return effect;
  });
}
