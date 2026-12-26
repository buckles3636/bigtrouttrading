import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { hashToken } from '../auth.ts';
import { betLabel } from '../bet-names.ts';
import { boardCache } from '../board.ts';
import { config } from '../config.ts';
import { correctionSchema, previewCorrection, saveCorrection } from '../corrections.ts';
import { db, events, transaction } from '../db.ts';
import { HttpError } from '../http-error.ts';
import { isPlayer, type Entry } from '../ledger.ts';
import { requireAdmin } from '../session.ts';

const manualMark = z.object({
  instrumentId: z.string().min(1).max(180),
  price: z.string().regex(/^\d{1,18}(\.\d{1,12})?$/),
  asOf: z.string().datetime({ offset: true }),
  evidence: z.string().min(10).max(2000),
});
const entryQuery = z.object({
  player: z.uuid().optional(),
  q: z.string().trim().max(100).default(''),
  removed: z.enum(['0', '1']).default('0'),
  before: z.uuid().optional(),
});
const logQuery = z.object({ before: z.coerce.number().int().positive().optional() });
const save = z.object({
  requestId: z.uuid(),
  version: z.string().min(1).max(64),
  change: correctionSchema,
});

const PAGE = 50;
const RESET_LINK_MINUTES = 60;

const record = (
  client: pg.PoolClient,
  adminId: string,
  action: string,
  request: object,
  { userId = null, reason = null }: { userId?: string | null; reason?: string | null } = {},
) =>
  client.query(
    'INSERT INTO admin_actions(request_id,admin_id,action,user_id,reason,request) VALUES($1,$2,$3,$4,$5,$6)',
    [randomUUID(), adminId, action, userId, reason, request],
  );

/** What the instrument is called on the site. The recorded name stays as it is, because an edit sends it back. */
const labelOf = (data: Entry | null) => (data?.type === 'trade' ? betLabel(data.instrument) : null);

async function listEntries(query: z.infer<typeof entryQuery>) {
  const { recorded: all, portfolios } = await boardCache.get();
  const names = new Map(portfolios.map((p): [string, string] => [p.id, p.name]));
  const replacedBy = new Map(all.flatMap((e) => (e.replaces ? [[e.replaces, e.id]] : [])));
  const words = query.q.toLowerCase().split(/\s+/).filter(Boolean);
  const found = all
    .filter((e) => {
      if (!names.has(e.userId) || (query.player && e.userId !== query.player)) return false;
      if (e.voidedAt && query.removed === '0') return false;
      const { data } = e;
      const text = [
        names.get(e.userId),
        data.type,
        data.note,
        e.voidReason,
        e.createdReason,
        ...(data.type === 'trade'
          ? [labelOf(data), data.instrument.label, data.instrument.id, data.platform]
          : []),
      ]
        .join(' ')
        .toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .reverse();
  const start = query.before ? found.findIndex((e) => e.id === query.before) + 1 : 0;
  const page = found.slice(start, start + PAGE);
  return {
    entries: page.map((e) => ({
      ...e,
      name: names.get(e.userId),
      label: labelOf(e.data),
      replacedBy: replacedBy.get(e.id) ?? null,
    })),
    total: found.length,
    next: found.length > start + PAGE ? page.at(-1)!.id : null,
  };
}

async function listPlayers() {
  const { all, portfolios } = await boardCache.get();
  const accounts = new Map(
    (
      await db.query(
        'SELECT id,email,email_verified_at IS NOT NULL AS verified,password_hash IS NOT NULL AS ready FROM users',
      )
    ).rows.map((u) => [u.id as string, u]),
  );
  const lastTrade = new Map<string, string>();
  for (const e of all)
    if (e.data.type === 'trade' && !e.voidedAt) lastTrade.set(e.userId, e.publishedAt);
  return {
    players: portfolios.map((p) => ({
      id: p.id,
      name: p.name,
      value: p.equity,
      profit: p.profit,
      rebuys: p.rebuys,
      lastTrade: lastTrade.get(p.id) ?? null,
      email: accounts.get(p.id)?.email ?? null,
      emailVerified: accounts.get(p.id)?.verified ?? false,
    })),
  };
}

export async function adminRoutes(app: FastifyInstance) {
  // One gate for everything below, so a new route cannot forget it.
  await app.register(
    async (admin) => {
      admin.addHook('onRequest', async (req) => {
        await requireAdmin(req);
      });

      admin.get('/entries', (req) => listEntries(entryQuery.parse(req.query)));
      admin.get('/players', () => listPlayers());

      admin.get('/instruments', async () => {
        const { recorded: all } = await boardCache.get();
        const known = new Map(
          all.flatMap((e) =>
            e.data.type === 'trade' && !e.voidedAt
              ? [[e.data.instrument.id, e.data.instrument] as const]
              : [],
          ),
        );
        return {
          instruments: [...known.values()]
            .map((instrument) => ({ instrument, label: betLabel(instrument) }))
            .sort((a, b) => a.label.localeCompare(b.label)),
        };
      });

      admin.get('/log', async (req) => {
        const { before } = logQuery.parse(req.query);
        const { rows } = await db.query(
          `SELECT a.id,a.at,a.action,a.reason,a.request,a.details,admin.name AS admin,player.name AS player,
           was.data AS was,now.data AS now
           FROM admin_actions a JOIN users admin ON admin.id=a.admin_id LEFT JOIN users player ON player.id=a.user_id
           LEFT JOIN events was ON was.id=a.event_id LEFT JOIN events now ON now.id=a.replacement_id
           WHERE $1::bigint IS NULL OR a.id<$1 ORDER BY a.id DESC LIMIT ${PAGE + 1}`,
          [before ?? null],
        );
        const actions = rows
          .slice(0, PAGE)
          .map((a) => ({ ...a, wasLabel: labelOf(a.was), nowLabel: labelOf(a.now) }));
        return { actions, next: rows.length > PAGE ? actions.at(-1)!.id : null };
      });

      admin.get('/mail', async () => {
        const { rows } = await db.query(
          `SELECT stopped,last_success_at AS "lastSuccess",last_error AS "lastError",last_error_at AS "lastErrorAt",
           (SELECT count(id)::int FROM mail_outbox) AS queued FROM mail_status`,
        );
        return { configured: config.mailConfigured, ...rows[0] };
      });

      admin.post('/entries/preview', async (req) => {
        const { id } = await requireAdmin(req);
        return previewCorrection(id, correctionSchema.parse(req.body));
      });

      admin.post('/entries', async (req) => {
        const { id } = await requireAdmin(req);
        const { requestId, version, change } = save.parse(req.body);
        const effect = await saveCorrection(id, requestId, version, change);
        boardCache.clear();
        return effect;
      });

      admin.post('/reset-link', async (req) => {
        const { id } = await requireAdmin(req);
        const { userId } = z.object({ userId: z.uuid() }).parse(req.body);
        const token = randomBytes(32).toString('hex');
        await transaction(async (client) => {
          if (!isPlayer(await events(client, userId))) throw new HttpError(404, 'Player not found');
          await client.query(
            "INSERT INTO password_resets VALUES($1,$2,now()+$3*interval '1 minute',NULL)",
            [hashToken(token), userId, RESET_LINK_MINUTES],
          );
          await record(client, id, 'reset-link', { userId }, { userId });
        });
        return { link: `${config.siteUrl}#reset/${token}`, minutes: RESET_LINK_MINUTES };
      });
    },
    { prefix: '/api/admin' },
  );

  app.post('/api/marks', async (req) => {
    const admin = await requireAdmin(req);
    const mark = manualMark.parse(req.body);
    if (Date.parse(mark.asOf) > Date.now())
      throw new HttpError(400, 'Valuation time cannot be in the future');
    const known = (await events()).some(
      (e) => e.data.type === 'trade' && e.data.instrument.id === mark.instrumentId,
    );
    if (!known) throw new HttpError(400, 'Unknown instrument');

    return transaction(async (client) => {
      await client.query('INSERT INTO manual_marks VALUES($1,$2,$3,$4,$5,$6,now())', [
        randomUUID(),
        admin.id,
        mark.instrumentId,
        mark.price,
        mark.asOf,
        mark.evidence,
      ]);
      await client.query(
        "INSERT INTO quotes(instrument_id,price,as_of,source,quality) VALUES($1,$2,$3,'Admin reviewed evidence','manual')",
        [mark.instrumentId, mark.price, mark.asOf],
      );
      await record(client, admin.id, 'price', mark, { reason: mark.evidence });
      return { ok: true };
    });
  });
}
