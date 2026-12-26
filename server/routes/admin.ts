import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { events, transaction } from '../db.ts';
import { HttpError } from '../http-error.ts';
import { requireAdmin } from '../session.ts';

const manualMark = z.object({
  instrumentId: z.string().min(1).max(180),
  price: z.string().regex(/^\d{1,18}(\.\d{1,12})?$/),
  asOf: z.string().datetime({ offset: true }),
  evidence: z.string().min(10).max(2000),
});

export function adminRoutes(app: FastifyInstance) {
  app.post('/api/marks', async (req) => {
    const admin = await requireAdmin(req, 'Only the administrator can review manual marks');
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
      return { ok: true };
    });
  });
}
