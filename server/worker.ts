import {db,migrate,events,quotes} from './db.ts';
import {calculate,type Instrument} from './ledger.ts';
import {futuresQuote} from './coinbase-futures.ts';
import {alpacaQuote} from './alpaca.ts';
import {environment} from './environment.ts';
import {schedule} from './rules.ts';
async function fetchJSON(url:string){const response=await fetch(url,{signal:AbortSignal.timeout(10000)});if(!response.ok)throw new Error(`Market feed HTTP ${response.status}`);return response.json() as Promise<any>;}
await migrate();
async function tick(){
 const all=await events();const instruments=new Map<string,Instrument>();
 for(const e of all)if(!e.voidedAt&&e.data.type==='trade')instruments.set(e.data.instrument.id,e.data.instrument);
 // No post-deadline quotes or snapshots are represented as competition performance.
 if(Date.now()>=Date.parse(schedule.end))return;
 for(const i of instruments.values()){
  try{
   let price:string|undefined,asOf:string|undefined,source='';
   if(i.provider==='coinbase_futures'){const q=await futuresQuote(i.providerId);price=q.price;asOf=q.asOf;source=q.source;}
   if(i.provider==='alpaca'){const q=await alpacaQuote(i);price=q.price;asOf=q.asOf;source=q.source;}
   if(i.provider==='coinbase'){
    const q=await fetchJSON(`https://api.coinbase.com/api/v3/brokerage/market/products/${encodeURIComponent(i.providerId)}`);
    price=q.price;asOf=new Date().toISOString();source='Coinbase public product (observed price)';
   }
   if(i.provider==='kalshi'){
    const {market:q}=await fetchJSON(`https://external-api.kalshi.com/trade-api/v2/markets/${encodeURIComponent(i.providerId)}`);
    const v=i.outcome==='no'?q.no_bid_dollars:q.yes_bid_dollars;
    if(q.status==='finalized'&&['yes','no'].includes(q.result)){price=q.result===i.outcome?'1':'0';source='Kalshi settlement';}
    else if(v!==undefined&&v!==null){price=String(v);source='Kalshi outcome bid';}
    asOf=new Date().toISOString();
   }
   if(price&&asOf&&/^\d+(\.\d+)?$/.test(price)&&Number.isFinite(Date.parse(asOf))&&Date.parse(asOf)<=Date.now()+60000)
    await db.query("INSERT INTO quotes(instrument_id,price,as_of,source,quality) VALUES($1,$2,$3,$4,'market')",[i.id,price,asOf,source]);
  }catch(e){console.error('Quote update failed',i.id,(e as Error).message);}
 }
 const c=await db.connect();try{await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(20260929)');
 const current=await events(),marks=await quotes(),users=(await c.query('SELECT id FROM users')).rows;
 for(const u of users){const p=calculate(current.filter(e=>e.userId===u.id),marks);await c.query('INSERT INTO snapshots(user_id,at,equity,profit,stale) VALUES($1,clock_timestamp(),$2,$3,$4)',[u.id,p.equity,p.profit,p.holdings.some(h=>h.stale)]);}
 await c.query('COMMIT');}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 await db.query('DELETE FROM sessions WHERE expires_at<now()');
}
let stopping=false;for(const s of ['SIGTERM','SIGINT'])process.on(s,()=>{stopping=true;});
while(!stopping){await tick().catch(e=>console.error('Worker cycle failed',e.message));await new Promise(r=>setTimeout(r,environment.sandbox?15000:60000));}
await db.end();
