import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { futuresProducts } from '../coinbase-futures.ts';
import { config } from '../config.ts';
import { HttpError } from '../http-error.ts';
import { resolveKalshi } from '../kalshi.ts';
import { requireUser } from '../session.ts';

export function marketRoutes(app: FastifyInstance) {
  app.get('/api/market-status', async (req) => {
    await requireUser(req);
    const { configured, stockFeed, optionFeed } = config.alpaca;
    return {
      alpacaConfigured: configured,
      stockFeed: configured ? stockFeed : null,
      optionFeed: configured ? optionFeed : null,
    };
  });

  app.get('/api/coinbase-futures', async (req) => {
    await requireUser(req);
    try {
      return { products: await futuresProducts() };
    } catch (error) {
      throw new HttpError(502, (error as Error).message);
    }
  });

  app.post('/api/resolve-kalshi', async (req) => {
    await requireUser(req);
    const { input } = z.object({ input: z.string().min(1).max(2000) }).parse(req.body);
    try {
      return await resolveKalshi(input);
    } catch (error) {
      throw new HttpError(400, (error as Error).message);
    }
  });
}
