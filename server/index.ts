import { buildApp } from './app.ts';
import { config } from './config.ts';
import { db } from './db.ts';

const app = await buildApp();
await db.query('SELECT 1 FROM rule_versions LIMIT 1');
await app.listen({ port: config.port, host: '0.0.0.0' });

for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, async () => {
    await app.close();
    await db.end();
    process.exit(0);
  });
