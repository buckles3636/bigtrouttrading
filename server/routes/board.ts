import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { boardCache, historyRanges, playerHistory } from '../board.ts';
import { conditionalJSON } from '../cache.ts';
import { config } from '../config.ts';
import { db } from '../db.ts';
import { HttpError } from '../http-error.ts';
import type { calculate } from '../ledger.ts';
import { publicProfile } from '../public-profile.ts';
import { hasConsent } from '../rules.ts';
import { currentUser } from '../session.ts';

type Portfolio = ReturnType<typeof calculate> & {
  id: string;
  name: string;
  history: { at: string | Date; equity: string | null; profit: string | null; stale: boolean }[];
};
type Range = keyof typeof historyRanges;

const ranges = Object.keys(historyRanges) as [Range, ...Range[]];
const TAPE_LENGTH = 200;

/** Public projection: only fields explicitly approved for public display. */
function publicPortfolio(p: Portfolio) {
  return {
    id: p.id,
    name: p.name,
    equity: p.equity,
    uncommittedCash: p.uncommittedCash,
    invested: p.invested,
    prizeValue: p.prizeValue,
    profit: p.profit,
    rebuys: p.rebuys,
    buyInNumber: p.buyInNumber,
    holdings: p.holdings.map((h, index) => ({
      instrument: {
        id: String(index),
        label: h.instrument.label,
        kind: h.instrument.kind,
        outcome: h.instrument.outcome,
      },
      quantity: h.quantity,
    })),
    history: p.history.map(({ at, equity, profit, stale }) => ({ at, equity, profit, stale })),
  };
}

export function boardRoutes(app: FastifyInstance) {
  app.get('/api/public-board', async (req, reply) => {
    const { portfolios, chances, serverTime } = await boardCache.get();
    return conditionalJSON(req, reply, {
      portfolios: portfolios.map(publicPortfolio),
      chances,
      serverTime,
      sandbox: config.sandbox,
    });
  });

  app.get('/api/public-profiles/:id', async (req, reply) => {
    const { books, all, corrections, replaced } = await boardCache.get();
    const removedTrades = (id: string) =>
      all
        .filter(
          (e) => e.userId === id && e.voidedAt && e.data.type === 'trade' && !replaced.has(e.id),
        )
        .map((e) => ({
          id: e.id,
          data: e.data,
          published_at: e.publishedAt,
          voided_at: e.voidedAt,
        }))
        .reverse();
    const profile = await publicProfile(
      db,
      req.params,
      req.query,
      (id) => books.get(id),
      removedTrades,
      (id) => corrections.get(id),
    );
    if (!profile || !books.has(profile.person.id))
      throw new HttpError(404, 'Participant not found');
    return conditionalJSON(req, reply, profile);
  });

  app.get('/api/public-profiles/:id/history', async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { range } = z.object({ range: z.enum(ranges).default('all') }).parse(req.query);
    if (!(await boardCache.get()).books.has(id)) throw new HttpError(404, 'Participant not found');
    return conditionalJSON(req, reply, {
      range,
      ...(await playerHistory(id, range)),
      serverTime: new Date().toISOString(),
    });
  });

  // Logged-out visitors see everything participants see about portfolios and the tape; only personal
  // fields (me, rules acceptance) and trading require sign-in.
  app.get('/api/pond', async (req, reply) => {
    const me = await currentUser(req);
    const { all, portfolios, chances, books, corrections, replaced, serverTime } =
      await boardCache.get();
    // The latest entries for everyone, plus all of your own.
    const tape = all
      .filter((e) => !replaced.has(e.id))
      .filter((e, i, shown) => i >= shown.length - TAPE_LENGTH || e.userId === me?.id)
      .map((e) => ({
        id: e.id,
        userId: e.userId,
        publishedAt: e.publishedAt,
        voidedAt: e.voidedAt,
        voidReason: e.voidReason,
        data: e.data,
        correction: corrections.get(e.id),
      }))
      .reverse();
    const tapeValues = Object.fromEntries(
      tape
        .map((e) => [e.id, books.get(e.userId)?.values[e.id] ?? null])
        .filter(([, value]) => value),
    );
    return conditionalJSON(req, reply, {
      me,
      sandbox: config.sandbox,
      needsRulesAcceptance: !!me?.player && !hasConsent(me.rules_version),
      alpacaConfigured: me ? config.alpaca.configured : false,
      screenshotEnabled: me?.player ? config.openai.configured : false,
      timezone: config.schedule.timezone,
      schedule: config.schedule,
      scoringStatus: 'Live standings',
      portfolios,
      chances,
      tape,
      tapeValues,
      serverTime,
    });
  });
}
