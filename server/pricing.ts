import {calculate,type Event,type Instrument,type Quote} from './ledger.ts';
import {alpacaQuote} from './alpaca.ts';
import {futuresQuote} from './coinbase-futures.ts';
export function openPriceGroups(all:Event[]){
 const people=new Map<string,Event[]>();for(const e of all){const list=people.get(e.userId)||[];list.push(e);people.set(e.userId,list);}
 const groups=new Map<string,{instrument:Instrument;ids:Set<string>}>();
 for(const list of people.values())for(const {instrument:i} of calculate(list).holdings){
  if(i.provider==='manual')continue;
  const key=JSON.stringify([i.provider,i.providerId,i.kind==='option'?'option':'asset',i.outcome||'']);
  let group=groups.get(key);if(!group){group={instrument:i,ids:new Set()};groups.set(key,group);}group.ids.add(i.id);
 }
 return [...groups.values()];
}
export async function parallelLimit<T>(items:T[],concurrency:number,work:(item:T)=>Promise<void>){
 let next=0;await Promise.all(Array.from({length:Math.min(concurrency,items.length)},async()=>{while(next<items.length)await work(items[next++]);}));
}
export function sameQuote(a:Quote|undefined,b:Quote){return !!a&&a.price===b.price&&Date.parse(a.asOf)===Date.parse(b.asOf)&&a.source===b.source&&a.quality===b.quality;}
async function fetchJSON(url:string){const response=await fetch(url,{signal:AbortSignal.timeout(10000),redirect:'error'});if(!response.ok)throw new Error(`Market feed HTTP ${response.status}`);return response.json() as Promise<any>;}
export async function marketQuote(i:Instrument):Promise<Quote>{
 if(i.provider==='alpaca')return alpacaQuote(i);
 if(i.provider==='coinbase_futures')return {...await futuresQuote(i.providerId),quality:'market'};
 let price:string|undefined,source='';
 if(i.provider==='coinbase'){const q=await fetchJSON(`https://api.coinbase.com/api/v3/brokerage/market/products/${encodeURIComponent(i.providerId)}`);price=q.price;source='Coinbase public product (observed price)';}
 if(i.provider==='kalshi'){
  const {market:q}=await fetchJSON(`https://external-api.kalshi.com/trade-api/v2/markets/${encodeURIComponent(i.providerId)}`);
  const v=i.outcome==='no'?q.no_bid_dollars:q.yes_bid_dollars;
  if(q.status==='finalized'&&['yes','no'].includes(q.result)){price=q.result===i.outcome?'1':'0';source='Kalshi settlement';}
  else if(v!==undefined&&v!==null){price=String(v);source='Kalshi outcome bid';}
 }
 if(!price||!/^\d+(\.\d+)?$/.test(price))throw new Error('No valid market price');
 return {price,asOf:new Date().toISOString(),source,quality:'market'};
}
