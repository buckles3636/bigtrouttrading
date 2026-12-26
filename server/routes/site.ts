import type { FastifyInstance } from 'fastify';
import type { PublicConfig } from '../../shared/competition.ts';
import { config } from '../config.ts';
import { db } from '../db.ts';
import { rulesText, rulesVersion } from '../rules.ts';

export function siteRoutes(app: FastifyInstance) {
  app.get('/api/health', async () => {
    await db.query('SELECT 1');
    return { status: 'ok', scoring: 'provisional', sandbox: config.sandbox };
  });

  app.get('/api/config', async (): Promise<PublicConfig> => ({
    sandbox: config.sandbox,
    mail: config.mailConfigured,
    competition: config.competition,
    ...config.terms,
  }));

  app.get('/api/rules', async () => ({
    text: rulesText,
    version: rulesVersion,
    schedule: config.schedule,
    sandbox: config.sandbox,
  }));
}
