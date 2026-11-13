import {writeFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {db,events,quotes} from './db.ts';
import {automaticRebuy} from './rebuy.ts';
import {environment} from './environment.ts';
import {schedule} from './rules.ts';
import {groupEvents} from './board.ts';
import {openPriceGroups,marketQuote,parallelLimit,sameQuote} from './pricing.ts';
async function tick(){
 await db.query('DELETE FROM sessions WHERE expires_at<now()');
 await db.query('DELETE FROM password_resets WHERE expires_at<now()');
 if(Date.now()>=Date.parse(schedule.end))return;
 const [all,previous]=await Promise.all([events(),quotes()]);
 await parallelLimit(openPriceGroups(all),4,async({instrument,ids})=>{
  try{
   const q=await marketQuote(instrument);
   for(const id of ids)if(!sameQuote(previous[id],q))await db.query('INSERT INTO quotes(instrument_id,price,as_of,source,quality) VALUES($1,$2,$3,$4,$5)',[id,q.price,q.asOf,q.source,q.quality]);
  }catch(e){console.error('Quote update failed',instrument.id,(e as Error).message);}
 });
 const c=await db.connect();try{
  await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(20260929)');
  // Use this connection for all locked reads, avoiding pool starvation.
  const current=groupEvents(await events(c)),marks=await quotes(c),users=(await c.query('SELECT id FROM users')).rows;
  for(const u of users){
   const p=await automaticRebuy(c,u.id,current.get(u.id)||[],marks),stale=p.holdings.some(h=>h.stale);
   await c.query(`INSERT INTO snapshots(user_id,at,equity,profit,stale)
    SELECT $1,clock_timestamp(),$2,$3,$4 WHERE NOT EXISTS(
     SELECT 1 FROM (SELECT equity,profit,stale,at FROM snapshots WHERE user_id=$1 ORDER BY at DESC,id DESC LIMIT 1) s
     WHERE s.equity IS NOT DISTINCT FROM $2::numeric AND s.profit IS NOT DISTINCT FROM $3::numeric AND s.stale=$4
     AND s.at>now()-interval '15 minutes')`,[u.id,p.equity,p.profit,stale]);
  }
  await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
const stop=new AbortController();for(const s of ['SIGTERM','SIGINT'])process.on(s,()=>stop.abort());
if(process.argv.includes('--once')){await tick();}
else while(!stop.signal.aborted){
 const started=Date.now();
 await tick().then(()=>writeFile('/tmp/worker-heartbeat',String(Date.now()))).catch(e=>console.error('Worker cycle failed',e.message));
 await delay(Math.max(1000,(environment.sandbox?15000:60000)-(Date.now()-started)),undefined,{signal:stop.signal}).catch(()=>{});
}
await db.end();
