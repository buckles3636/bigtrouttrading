import {automaticRebuy} from './rebuy.ts';
import {publicProfile} from './public-profile.ts';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import {randomBytes,randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {existsSync} from 'node:fs';
import {z} from 'zod';
import {db,events,quotes} from './db.ts';
import {calculate,eventSchema,instrumentKey,type Event} from './ledger.ts';
import {environment} from './environment.ts';
const app=Fastify({logger:true,bodyLimit:32768,requestTimeout:15000,connectionTimeout:15000,maxRequestsPerSocket:1000});
import {hashToken as hash,equalSecret,hashPassword,verifyPassword} from './auth.ts';
import {normalizeName} from './names.ts';
import Decimal from 'decimal.js';
const alpacaConfigured=process.env.ALPACA_CONFIGURED==='true';
import {checkLeverageLimit} from './leverage-rule.ts';
import {futuresProducts,futuresProduct} from './coinbase-futures.ts';
import {resolveKalshi} from './kalshi.ts';
import {rulesText,rulesVersion,schedule} from './rules.ts';
import {passwordSchema,needsConsent,installLimits,passwordWork} from './security.ts';
import {boardCache,playerHistory,historyRanges} from './board.ts';
import {backupStatus} from './backup-status.ts';
import {conditionalJSON} from './cache.ts';
const dummyHash=await hashPassword(randomBytes(32).toString('hex'));

const origin=process.env.APP_ORIGIN||'http://localhost:8100';
const secure=origin.startsWith('https:');
const allowedOrigins=new Set([origin,...(process.env.APP_ALLOWED_ORIGINS||'').split(',').filter(Boolean)]);
await app.register(cookie);
await installLimits(app,{secret:process.env.RATE_LIMIT_SECRET||'',cookieName:environment.sandbox?'trout_sandbox_browser':'trout_browser',cookiePath:environment.cookiePath,secure,user});
app.addHook('onSend',async(_req,reply)=>{if(_req.method==='POST'&&reply.statusCode<300&&['/api/register','/api/events','/api/void-trade','/api/marks'].includes(_req.routeOptions.url||''))boardCache.clear();reply.header('Cache-Control','no-store');reply.header('X-Content-Type-Options','nosniff');reply.header('Referrer-Policy','same-origin');reply.header('Content-Security-Policy',"default-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");});
app.addHook('preHandler',async(req,reply)=>{
 if(req.method!=='GET'&&req.method!=='HEAD'&&!allowedOrigins.has(req.headers.origin||''))return reply.code(403).send({error:'Request origin not allowed'});
 if(needsConsent(req)){const me=await user(req);if(me&&me.rules_version!==rulesVersion)return reply.code(409).send({error:'Read and accept the updated rules before continuing'});}
});
app.setErrorHandler((error,_req,reply)=>{if(error instanceof z.ZodError)return reply.code(400).send({error:error.issues.map(i=>i.message).join('; ')});if((error as any).statusCode===429)return reply.code(429).send({error:'Too many attempts. Please wait a minute.'});app.log.error(error);const status=(error as any).statusCode;reply.code(status>=400&&status<500?status:status===503?503:500).send({error:status===503?'The pond is busy. Try again shortly.':'Request could not be completed'});});
const userCache=new WeakMap<object,any>();
async function user(req:any){if(userCache.has(req))return userCache.get(req);const token=req.cookies[environment.cookieName];if(!token||! /^[a-f0-9]{64}$/.test(token))return null;const me=(await db.query('SELECT u.id,u.name,u.role,u.rules_version FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now()',[hash(token)])).rows[0]??null;userCache.set(req,me);return me;}
app.get('/api/health',async()=>{await db.query('SELECT 1');return {status:'ok',scoring:'provisional',sandbox:environment.sandbox};});
app.get('/api/rules',async()=>({text:rulesText,version:rulesVersion,schedule,sandbox:environment.sandbox}));
app.get('/api/market-status',async(req,reply)=>{if(!await user(req))return reply.code(401).send({error:'Sign in first'});return {alpacaConfigured,stockFeed:alpacaConfigured?(process.env.ALPACA_STOCK_FEED||'iex'):null,optionFeed:alpacaConfigured?(process.env.ALPACA_OPTION_FEED||'indicative'):null};});
app.get('/api/coinbase-futures',async(req,reply)=>{if(!await user(req))return reply.code(401).send({error:'Sign in first'});try{return {products:await futuresProducts()};}catch(e){return reply.code(502).send({error:(e as Error).message});}});
app.post('/api/resolve-kalshi',async(req,reply)=>{
 if(!await user(req))return reply.code(401).send({error:'Sign in first'});
 const {input}=z.object({input:z.string().min(1).max(2000)}).parse(req.body);
 try{return await resolveKalshi(input);}catch(e){return reply.code(400).send({error:(e as Error).message});}
});
app.post('/api/accept-rules',async(req,reply)=>{
 const me=await user(req);if(!me)return reply.code(401).send({error:'Sign in first'});
 z.object({acceptedRules:z.literal(true),rulesVersion:z.literal(rulesVersion)}).parse(req.body);
 const c=await db.connect();try{await c.query('BEGIN');await c.query('INSERT INTO rule_acceptances(user_id,version) VALUES($1,$2) ON CONFLICT DO NOTHING',[me.id,rulesVersion]);await c.query('UPDATE users SET rules_version=$1,rules_accepted_at=now() WHERE id=$2',[rulesVersion,me.id]);await c.query('COMMIT');return {ok:true};}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
});
function setSession(reply:any,token:string){reply.setCookie(environment.cookieName,token,{httpOnly:true,secure,sameSite:'strict',path:environment.cookiePath,maxAge:2592000});}
app.post('/api/register',async(req,reply)=>{
 const body=z.object({name:z.string().max(100),registrationPassword:z.string().max(200),password:passwordSchema,confirmPassword:z.string(),acceptedRules:z.literal(true),rulesVersion:z.literal(rulesVersion),confirmedFunding:z.literal(true)}).parse(req.body);
 const secret=process.env.REGISTRATION_PASSWORD;
 if(!secret)return reply.code(503).send({error:'Registration is not configured yet'});
 if(!equalSecret(body.registrationPassword,secret))return reply.code(401).send({error:'Incorrect new-user password'});
 if(body.password!==body.confirmPassword)return reply.code(400).send({error:'Personal passwords must match'});
 let name;try{name=normalizeName(body.name);}catch(e){return reply.code(400).send({error:(e as Error).message});}
 if(Date.now()>=Date.parse(schedule.end))return reply.code(403).send({error:'Competition registration has closed'});
 const encoded=await passwordWork(()=>hashPassword(body.password)),id=randomUUID(),session=randomBytes(32).toString('hex');
 const c=await db.connect();try{await c.query('BEGIN');
 await c.query('INSERT INTO users(id,name,name_key,password_hash,rules_version,rules_accepted_at) VALUES($1,$2,$3,$4,$5,now())',[id,name.name,name.key,encoded,rulesVersion]);
 await c.query('INSERT INTO rule_acceptances(user_id,version) VALUES($1,$2)',[id,rulesVersion]);
 await c.query('INSERT INTO events(id,user_id,request_id,data) VALUES($1,$2,$3,$4)',[randomUUID(),id,randomUUID(),{type:'initial',amount:'100',note:environment.sandbox?'Simulated $100 sandbox starting balance':'Participant confirmed $100 of personal competition capital at registration'}]);
 await c.query('INSERT INTO snapshots(user_id,equity,profit) VALUES($1,100,0)',[id]);
 await c.query("INSERT INTO sessions VALUES($1,$2,now()+interval '30 days')",[hash(session),id]);await c.query('COMMIT');setSession(reply,session);return {ok:true};
 }catch(e){await c.query('ROLLBACK');if((e as any).code==='23505')return reply.code(409).send({error:'That name is already registered. Sign in or use your full name.'});throw e;}finally{c.release();}
});
app.post('/api/login',async(req,reply)=>{
 const body=z.object({name:z.string().max(100),password:z.string().max(128)}).parse(req.body);
 let key;try{key=normalizeName(body.name).key;}catch{return reply.code(401).send({error:'Name or personal password is incorrect'});}
 const account=(await db.query('SELECT id,password_hash FROM users WHERE name_key=$1',[key])).rows[0];
 const valid=await passwordWork(()=>verifyPassword(body.password,account?.password_hash||dummyHash));
 if(!account||!valid)return reply.code(401).send({error:'Name or personal password is incorrect'});
 if(!passwordSchema.safeParse(body.password).success){const token=randomBytes(32).toString('hex');await db.query("INSERT INTO password_resets VALUES($1,$2,now()+interval '15 minutes',NULL)",[hash(token),account.id]);return {passwordUpgradeRequired:true,token};}
 const session=randomBytes(32).toString('hex');await db.query("INSERT INTO sessions VALUES($1,$2,now()+interval '30 days')",[hash(session),account.id]);setSession(reply,session);return {ok:true};
});
app.post('/api/reset-password',async(req,reply)=>{
 const b=z.object({token:z.string().min(32).max(200),password:passwordSchema}).parse(req.body);
 if(!(await db.query('SELECT 1 FROM password_resets WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now()',[hash(b.token)])).rowCount)return reply.code(400).send({error:'Reset code is invalid or expired'});
 const encoded=await passwordWork(()=>hashPassword(b.password)),c=await db.connect();try{await c.query('BEGIN');
 const r=await c.query('UPDATE password_resets SET used_at=now() WHERE token_hash=$1 AND used_at IS NULL AND expires_at>now() RETURNING user_id',[hash(b.token)]);
 if(!r.rowCount){await c.query('ROLLBACK');return reply.code(400).send({error:'Reset code is invalid or expired'});}
 await c.query('UPDATE users SET password_hash=$1 WHERE id=$2',[encoded,r.rows[0].user_id]);await c.query('DELETE FROM sessions WHERE user_id=$1',[r.rows[0].user_id]);await c.query('COMMIT');return {ok:true};
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
});
app.post('/api/logout',async(req,reply)=>{const token=req.cookies[environment.cookieName];if(token)await db.query('DELETE FROM sessions WHERE token_hash=$1',[hash(token)]);reply.clearCookie(environment.cookieName,{path:environment.cookiePath});return {ok:true};});
// Public projection contains only fields explicitly approved for public display.
app.get('/api/public-board',async(req,reply)=>{
 const {portfolios,serverTime}=await boardCache.get();
 return conditionalJSON(req,reply,{portfolios:portfolios.map(p=>({id:p.id,name:p.name,equity:p.equity,uncommittedCash:p.uncommittedCash,invested:p.invested,prizeValue:p.prizeValue,profit:p.profit,rebuys:p.rebuys,buyInNumber:p.buyInNumber,holdings:p.holdings.map((h:any,index:number)=>({instrument:{id:String(index),label:h.instrument.label,kind:h.instrument.kind,outcome:h.instrument.outcome},quantity:h.quantity})),history:p.history.map(({at,equity,stale}:any)=>({at,equity,stale}))})),serverTime,sandbox:environment.sandbox});
});
app.get('/api/public-profiles/:id',async(req,reply)=>{
 const {books,all}=await boardCache.get();
 const profile=await publicProfile(db,req.params,req.query,id=>books.get(id),id=>all.filter(e=>e.userId===id&&e.voidedAt&&e.data.type==='trade').map(e=>({id:e.id,data:e.data,published_at:e.publishedAt,voided_at:e.voidedAt})).reverse());
 if(!profile)return reply.code(404).send({error:'Participant not found'});
 return conditionalJSON(req,reply,profile);
});
app.get('/api/public-profiles/:id/history',async(req,reply)=>{
 const {id}=z.object({id:z.string().uuid()}).parse(req.params);
 const {range}=z.object({range:z.enum(Object.keys(historyRanges) as [keyof typeof historyRanges,...(keyof typeof historyRanges)[]]).default('all')}).parse(req.query);
 const person=await db.query('SELECT id FROM users WHERE id=$1',[id]);
 if(!person.rowCount)return reply.code(404).send({error:'Participant not found'});
 return conditionalJSON(req,reply,{range,history:await playerHistory(id,range),serverTime:new Date().toISOString()});
});
app.get('/api/pond',async(req,reply)=>{
 // Owner decision 2026-11-13: logged-out visitors see everything participants see about portfolios and the tape;
 // only personal fields (me, rules acceptance, admin backup status) and trading require sign-in.
 const me=await user(req);
 const {all,portfolios,books,serverTime}=await boardCache.get();
 const tape=all.filter((e,i)=>i>=all.length-200||e.userId===me?.id).reverse();
 if(!me)return conditionalJSON(req,reply,{me:null,sandbox:environment.sandbox,needsRulesAcceptance:false,alpacaConfigured:false,timezone:schedule.timezone,schedule,scoringStatus:'Pre-tax standings; actual tax reconciled at final roundup',portfolios,tape,tapeValues:Object.fromEntries(tape.map(e=>[e.id,books.get(e.userId)?.values[e.id]??null]).filter(([,v])=>v)),serverTime});
 const tapeValues=Object.fromEntries(tape.map(e=>[e.id,books.get(e.userId)?.values[e.id]??null]).filter(([,v])=>v));
 return conditionalJSON(req,reply,{me,...(me.role==='admin'&&!environment.sandbox?{backup:backupStatus()}:{}),sandbox:environment.sandbox,needsRulesAcceptance:me.rules_version!==rulesVersion,alpacaConfigured,timezone:schedule.timezone,schedule,scoringStatus:'Pre-tax standings; actual tax reconciled at final roundup',portfolios,tape,tapeValues,serverTime});
});
app.post('/api/events',async(req,reply)=>{
 const me=await user(req);if(!me)return reply.code(401).send({error:'Sign in first'});
 if(Date.now()<Date.parse(schedule.start)||Date.now()>=Date.parse(schedule.end))return reply.code(403).send({error:'The competition is not open for entries'});
 const {requestId,data}=z.object({requestId:z.string().uuid(),data:eventSchema}).parse(req.body);
 if(data.type==='initial')return reply.code(403).send({error:'Starting capital is recorded during enrollment'});
 if(data.type==='trade'&&(Date.parse(data.executedAt)<Date.parse(schedule.start)||Date.parse(data.executedAt)>=Date.parse(schedule.end)))return reply.code(400).send({error:'Execution time must fall within the competition period'});
 if(data.type==='trade'&&data.instrument.kind==='prediction'&&Number(data.price)>1)return reply.code(400).send({error:'Prediction contracts cost at most $1. Enter the price in dollars, e.g. 0.54 for 54¢.'});
 if(data.type==='trade'&&Date.parse(data.executedAt)>Date.now()+60000)return reply.code(400).send({error:'Execution time cannot be in the future'});
 if(data.type==='trade'&&data.instrument.kind==='perp'){
  try{const p=await futuresProduct(data.instrument.providerId);if(!new Decimal(p.multiplier).eq(data.instrument.multiplier))return reply.code(400).send({error:'Contract size does not match Coinbase'});if(!new Decimal(data.quantity).isInteger())return reply.code(400).send({error:'Use whole Coinbase futures contracts'});}catch(e){return reply.code(400).send({error:(e as Error).message});}
 }
 const client=await db.connect();try{
 await client.query('BEGIN');await client.query("SELECT pg_advisory_xact_lock(20260929)");await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[me.id]);
 const existing=await client.query('SELECT id,data FROM events WHERE user_id=$1 AND request_id=$2',[me.id,requestId]);
 if(existing.rowCount){await client.query('ROLLBACK');if(JSON.stringify(existing.rows[0].data)!==JSON.stringify(JSON.parse(JSON.stringify(data)))){ // Compare canonical jsonb in SQL below.
 const same=await db.query('SELECT $1::jsonb=$2::jsonb AS same',[existing.rows[0].data,data]);if(!same.rows[0].same)return reply.code(409).send({error:'Request ID already used for a different entry'});
 }return {id:existing.rows[0].id};}
 if(data.type==='rebuy'){await client.query('ROLLBACK');return reply.code(400).send({error:'Rebuys are recorded automatically when total competition value falls below $20. Do not enter another deposit.'});}
 const all=(await client.query('SELECT id,user_id AS "userId",published_at AS "publishedAt",voided_at AS "voidedAt",data FROM events ORDER BY published_at,id')).rows as Event[];
 if(data.type==='trade')for(const e of all)if(e.data.type==='trade'&&e.data.instrument.id===data.instrument.id&&instrumentKey(e.data.instrument)!==instrumentKey(data.instrument)){await client.query('ROLLBACK');return reply.code(400).send({error:'Instrument ID already has different contract details'});}
 const own=all.filter(e=>e.userId===me.id),marks=await quotes(client);
 await automaticRebuy(client,me.id,own,marks);
 try{checkLeverageLimit(own,data,marks);calculate([...own,{id:'pending',userId:me.id,publishedAt:new Date().toISOString(),data}]);}catch(e){await client.query('ROLLBACK');return reply.code(400).send({error:(e as Error).message});}
 const id=randomUUID();await client.query('INSERT INTO events(id,user_id,request_id,data) VALUES($1,$2,$3,$4)',[id,me.id,requestId,data]);
 own.push({id,userId:me.id,publishedAt:new Date().toISOString(),data});
 const p=await automaticRebuy(client,me.id,own,marks);
 await client.query('INSERT INTO snapshots(user_id,at,equity,profit,stale) VALUES($1,clock_timestamp(),$2,$3,$4)',[me.id,p.equity,p.profit,p.holdings.some(h=>h.stale)]);
 await client.query('COMMIT');boardCache.clear();return {id};
 }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
});
app.post('/api/void-trade',async(req,reply)=>{
 const me=await user(req);if(!me)return reply.code(401).send({error:'Sign in first'});
 if(Date.now()>=Date.parse(schedule.end))return reply.code(403).send({error:'Trade corrections are closed after the competition deadline'});
 const b=z.object({id:z.string().uuid(),reason:z.string().trim().min(3).max(300)}).parse(req.body);
 const c=await db.connect();try{
  await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(20260929)');
  const target=(await c.query('SELECT * FROM events WHERE id=$1 AND user_id=$2 FOR UPDATE',[b.id,me.id])).rows[0];
  if(!target||target.data.type!=='trade'){await c.query('ROLLBACK');return reply.code(404).send({error:'Trade not found in your account'});}
  if(target.voided_at){await c.query('ROLLBACK');return {ok:true};}
  await c.query('UPDATE events SET voided_at=clock_timestamp(),void_reason=$2 WHERE id=$1',[b.id,b.reason]);
  const all=(await c.query('SELECT id,user_id AS "userId",published_at AS "publishedAt",voided_at AS "voidedAt",data FROM events WHERE user_id=$1 ORDER BY published_at,id',[me.id])).rows;
  let p;try{p=await automaticRebuy(c,me.id,all,await quotes(c));}catch{await c.query('ROLLBACK');return reply.code(409).send({error:'This trade affects later cash activity. Ask the administrator to review the correction.'});}
  await c.query('INSERT INTO snapshots(user_id,at,equity,profit,stale) VALUES($1,clock_timestamp(),$2,$3,$4)',[me.id,p.equity,p.profit,p.holdings.some(h=>h.stale)]);
  await c.query('COMMIT');return {ok:true};
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
});
app.post('/api/marks',async(req,reply)=>{
 const me=await user(req);if(!me||me.role!=='admin')return reply.code(403).send({error:'Only the administrator can review manual marks'});
 const b=z.object({instrumentId:z.string().min(1).max(180),price:z.string().regex(/^\d{1,18}(\.\d{1,12})?$/),asOf:z.string().datetime({offset:true}),evidence:z.string().min(10).max(2000)}).parse(req.body);
 if(Date.parse(b.asOf)>Date.now())return reply.code(400).send({error:'Valuation time cannot be in the future'});
 if(!((await events()).some(e=>e.data.type==='trade'&&e.data.instrument.id===b.instrumentId)))return reply.code(400).send({error:'Unknown instrument'});
 const c=await db.connect();try{await c.query('BEGIN');await c.query('INSERT INTO manual_marks VALUES($1,$2,$3,$4,$5,$6,now())',[randomUUID(),me.id,b.instrumentId,b.price,b.asOf,b.evidence]);await c.query("INSERT INTO quotes(instrument_id,price,as_of,source,quality) VALUES($1,$2,$3,'Admin reviewed evidence','manual')",[b.instrumentId,b.price,b.asOf]);await c.query('COMMIT');return {ok:true};}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
});
app.get('/api/tax',async(req,reply)=>{const me=await user(req);if(!me)return reply.code(401).send({error:'Sign in first'});const r=await db.query('SELECT id,user_id,amount::text,already_deducted::text,evidence,submitted_at,approved_at FROM tax_declarations WHERE user_id=$1 ORDER BY submitted_at DESC',[me.id]);return {open:Date.now()>=Date.parse(schedule.end),declarations:r.rows};});
app.post('/api/tax',async(req,reply)=>{
 const me=await user(req);if(!me)return reply.code(401).send({error:'Sign in first'});if(Date.now()<Date.parse(schedule.end))return reply.code(403).send({error:'Tax declarations open at the final roundup'});
 const amount=z.string().regex(/^\d{1,12}(\.\d{1,2})?$/);const b=z.object({amount,alreadyDeducted:amount,evidence:z.string().min(10).max(2000)}).parse(req.body);
 if(new Decimal(b.alreadyDeducted).gt(b.amount))return reply.code(400).send({error:'Already deducted tax cannot exceed total tax paid'});
 await db.query('INSERT INTO tax_declarations(id,user_id,amount,already_deducted,evidence) VALUES($1,$2,$3,$4,$5)',[randomUUID(),me.id,b.amount,b.alreadyDeducted,b.evidence]);return {ok:true};
});
if(existsSync(resolve('dist')))await app.register(staticFiles,{root:resolve('dist')});
await db.query('SELECT 1 FROM rule_versions LIMIT 1');await app.listen({port:Number(process.env.PORT||8100),host:'0.0.0.0'});
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,async()=>{await app.close();await db.end();process.exit(0);});
