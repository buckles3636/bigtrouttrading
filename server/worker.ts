import type pg from 'pg';
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { db, events, quotes, transaction } from './db.ts';
import { automaticRebuy } from './rebuy.ts';
import { config } from './config.ts';
// Stops the worker too when the settings contradict the rules players agreed to.
import './rules.ts';
import { groupEvents } from './board.ts';
import { isPlayer } from './ledger.ts';
import { createMailer } from './mailer.ts';
import { rebuildQueued } from './snapshots.ts';
import { openPriceGroups, marketQuote, parallelLimit, sameQuote } from './pricing.ts';
import { countsAtResult, loadInstrumentContract, resultsClose } from './win-chances.ts';
async function tick() {
  await db.query('DELETE FROM sessions WHERE expires_at<now()');
  await db.query('DELETE FROM password_resets WHERE expires_at<now()');
  await db.query('DELETE FROM email_checks WHERE expires_at<now()');
  // Here and not in the mail loop, which does not run without a mail account.
  await db.query('DELETE FROM mail_outbox WHERE expires_at<now()');
  await db.query("DELETE FROM mail_log WHERE at<now()-interval '1 day'");
  await db.query("DELETE FROM screenshot_usage WHERE day<(now() AT TIME ZONE 'UTC')::date - 35");
  const ended = Date.now() >= Date.parse(config.schedule.end);
  if (ended && Date.now() >= resultsClose()) return;
  const [all, previous] = await Promise.all([events(), quotes()]);
  await parallelLimit(
    openPriceGroups(all, config.terms, previous),
    4,
    async ({ instrument, ids }) => {
      try {
        // After the end every other position keeps its closing price.
        if (
          ended &&
          (instrument.provider !== 'kalshi' ||
            !countsAtResult(await loadInstrumentContract(instrument)))
        )
          return;
        const q = await marketQuote(instrument);
        for (const id of ids)
          if (!sameQuote(previous[id], q))
            await db.query(
              'INSERT INTO quotes(instrument_id,price,as_of,source,quality) VALUES($1,$2,$3,$4,$5)',
              [id, q.price, q.asOf, q.source, q.quality],
            );
      } catch (e) {
        console.error('Quote update failed', instrument.id, (e as Error).message);
      }
    },
  );
  await transaction(recordValuations);
}
// Runs under the ledger lock, reading everything on the locked connection to avoid starving the pool.
async function recordValuations(client: pg.PoolClient) {
  await client.query('SELECT pg_advisory_xact_lock(20260929)');
  const current = groupEvents(await events(client)),
    marks = await quotes(client);
  for (const [userId, own] of current) {
    if (!isPlayer(own)) continue;
    const portfolio = await automaticRebuy(client, userId, own, marks),
      stale = portfolio.holdings.some((h) => h.stale);
    // An unchanged valuation is only re-recorded as a heartbeat every 15 minutes.
    await client.query(
      `INSERT INTO snapshots(user_id,at,equity,profit,stale)
    SELECT $1,clock_timestamp(),$2,$3,$4 WHERE NOT EXISTS(
     SELECT 1 FROM (SELECT equity,profit,stale,at FROM snapshots WHERE user_id=$1 ORDER BY at DESC,id DESC LIMIT 1) s
     WHERE s.equity IS NOT DISTINCT FROM $2::numeric AND s.profit IS NOT DISTINCT FROM $3::numeric AND s.stale=$4
     AND s.at>now()-interval '15 minutes')`,
      [userId, portfolio.equity, portfolio.profit, stale],
    );
  }
}
const stop = new AbortController();
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => stop.abort());
const mailer = config.mail && createMailer(db, config.mail);
// Apart from pricing, which can be slow and rests once the competition is over.
async function every5Seconds(name: string, work: () => Promise<void> | undefined) {
  while (!stop.signal.aborted) {
    await work()?.catch((e) => console.error(name, 'failed', e.code ?? e.name));
    await delay(5000, undefined, { signal: stop.signal }).catch(() => {});
  }
}
if (process.argv.includes('--once')) {
  await rebuildQueued(db);
  await tick();
  await mailer?.run();
} else {
  const chores = [
    every5Seconds('Mail', () => mailer?.run()),
    every5Seconds('Chart correction', () => rebuildQueued(db)),
  ];
  while (!stop.signal.aborted) {
    const started = Date.now();
    await tick()
      .then(() => writeFile('/tmp/worker-heartbeat', String(Date.now())))
      .catch((e) => console.error('Worker cycle failed', e.message));
    await delay(
      Math.max(1000, (config.sandbox ? 15000 : 60000) - (Date.now() - started)),
      undefined,
      { signal: stop.signal },
    ).catch(() => {});
  }
  await Promise.all(chores);
}
await db.end();
