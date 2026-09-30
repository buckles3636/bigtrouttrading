import Decimal from 'decimal.js';
import {z} from 'zod';
const decimal=z.string().regex(/^-?\d{1,18}(\.\d{1,12})?$/);
const positive=decimal.refine(x=>new Decimal(x).gt(0),'Must be positive');
const nonnegative=decimal.refine(x=>new Decimal(x).gte(0),'Must not be negative');
export const instrumentSchema=z.object({
 id:z.string().min(1).max(180),label:z.string().min(1).max(140),
 kind:z.enum(['stock','etf','option','crypto','prediction','custom','perp']),
 multiplier:positive.default('1'),currency:z.literal('USD').default('USD'),
 provider:z.enum(['manual','coinbase','kalshi','alpaca','coinbase_futures']).default('manual'),providerId:z.string().max(180).default(''),
 outcome:z.enum(['yes','no']).optional(),expiry:z.string().date().optional(),strike:positive.optional(),optionType:z.enum(['call','put']).optional(),
}).superRefine((v,c)=>{
 if(v.kind==='option'&&(!v.expiry||!v.strike||!v.optionType))c.addIssue({code:'custom',message:'Options require expiry, strike and call/put'});
 if(v.kind==='prediction'&&!v.outcome)c.addIssue({code:'custom',message:'Prediction contracts require an outcome'});
 if(v.provider==='coinbase'&&(v.kind!=='crypto'||! /^[A-Z0-9]{1,30}-USD$/.test(v.providerId)))c.addIssue({code:'custom',message:'Coinbase requires a crypto USD pair such as BTC-USD'});
 if(v.provider==='kalshi'&&(v.kind!=='prediction'||! /^[A-Za-z0-9_-]{1,140}$/.test(v.providerId)))c.addIssue({code:'custom',message:'Kalshi requires an exact contract ticker'});
 if(v.provider==='alpaca'&&(!['stock','etf','option'].includes(v.kind)||! /^[A-Z0-9.]{1,32}$/.test(v.providerId)))c.addIssue({code:'custom',message:'Alpaca requires a stock ticker or exact option contract symbol'});
 if(v.provider==='alpaca'&&v.kind==='option'){
  const match=/^([A-Z][A-Z0-9]{0,5})(\d{6})([CP])(\d{8})$/.exec(v.providerId);
  if(!match||match[2]!==v.expiry?.slice(2).replaceAll('-','')||match[3]!== (v.optionType==='call'?'C':'P')||!new Decimal(match?.[4]||0).div(1000).eq(v.strike||0))c.addIssue({code:'custom',message:'Alpaca option symbol must match expiry, strike and call/put'});
 }
 if(v.kind==='perp'&&v.provider!=='coinbase_futures')c.addIssue({code:'custom',message:'Perpetual futures require the Coinbase futures feed'});
 if(v.provider==='coinbase_futures'&&(v.kind!=='perp'||! /^[A-Z0-9-]{1,80}$/.test(v.providerId)))c.addIssue({code:'custom',message:'Select a Coinbase futures contract'});
 if(!['option','perp'].includes(v.kind)&&v.multiplier!=='1')c.addIssue({code:'custom',message:'Only options use a contract multiplier in this release'});
});
export const eventSchema=z.discriminatedUnion('type',[
 z.object({type:z.literal('trade'),instrument:instrumentSchema,quantity:decimal.refine(x=>!new Decimal(x).isZero()),price:nonnegative,fee:nonnegative.default('0'),leverage:positive.refine(x=>new Decimal(x).gte(1)&&new Decimal(x).lte(1000),'Leverage must be between 1 and 1000').optional(),margin:nonnegative.optional(),platform:z.string().min(1).max(80),executedAt:z.string().datetime({offset:true}),note:z.string().max(1000).default('')}),
 z.object({type:z.literal('funding'),amount:decimal.refine(x=>!new Decimal(x).isZero()),note:z.string().trim().min(3).max(1000)}),
 z.object({type:z.enum(['initial','rebuy','withdrawal','return','fee','income']),amount:positive,note:z.string().max(1000).default('')}),
]);
export type Entry=z.infer<typeof eventSchema>;
export type Instrument=z.infer<typeof instrumentSchema>;
export type Quote={price:string;asOf:string;source:string;quality:'market'|'manual';receivedAt?:string};
export type Event={id:string;userId:string;publishedAt:string;voidedAt?:string|null;voidReason?:string|null;data:Entry};
export function instrumentKey(i:Instrument){return JSON.stringify([i.id,i.kind,i.multiplier,i.currency,i.provider,i.providerId,i.outcome??'',i.expiry??'',i.strike??'',i.optionType??'']);}
export function calculate(events:Event[],quotes:Record<string,Quote>={},now=Date.now()){
 let cash=new Decimal(0),capital=new Decimal(0),withdrawn=new Decimal(0),fees=new Decimal(0),initials=0;
 const positions=new Map<string,{instrument:Instrument;quantity:Decimal;cost:Decimal;realized:Decimal;margin:Decimal}>();
 for(const {data:e} of events.filter(e=>!e.voidedAt)){
  if(e.type==='trade'){
   const q=new Decimal(e.quantity),p=new Decimal(e.price),m=new Decimal(e.instrument.multiplier);
   let pos=positions.get(e.instrument.id);
   if(pos&&instrumentKey(pos.instrument)!==instrumentKey(e.instrument))throw new Error('Instrument metadata conflicts with earlier trades');
   if(!pos){pos={instrument:e.instrument,quantity:new Decimal(0),cost:new Decimal(0),realized:new Decimal(0),margin:new Decimal(0)};positions.set(e.instrument.id,pos);}
   const old=pos.quantity,avg=old.isZero()?new Decimal(0):pos.cost.div(old),derivative=e.instrument.kind==='perp';
   if(derivative&&!p.gt(0))throw new Error('Futures execution price must be positive');
   if(derivative&&!q.isInteger())throw new Error('Coinbase US futures quantity must be whole contracts');
   const sameDirection=old.isZero()||old.isPositive()===q.isPositive();
   const closing=sameDirection?new Decimal(0):Decimal.min(old.abs(),q.abs());
   const opening=q.abs().minus(closing);
   if(derivative){
    if(opening.gt(0)&&!e.leverage&&e.margin===undefined)throw new Error('Enter leverage or margin for new futures exposure');
    if(closing.gt(0))pos.margin=pos.margin.mul(new Decimal(1).minus(closing.div(old.abs())));
    if(opening.gt(0)){const added=e.margin!==undefined?new Decimal(e.margin):opening.mul(p).mul(m).div(e.leverage!);if(!added.gt(0))throw new Error('Margin for new exposure must be positive');pos.margin=pos.margin.plus(added);}
   }
   if(old.isZero()||old.isPositive()===q.isPositive())pos.cost=pos.cost.plus(q.mul(p));
   else{
    const closed=Decimal.min(old.abs(),q.abs());
    const realized=p.minus(avg).mul(closed).mul(old.isPositive()?1:-1).mul(m);pos.realized=pos.realized.plus(realized);if(derivative)cash=cash.plus(realized);
    const next=old.plus(q);
    pos.cost=next.isZero()?new Decimal(0):next.isPositive()===old.isPositive()?next.mul(avg):next.mul(p);
   }
   pos.quantity=old.plus(q);cash=derivative?cash.minus(e.fee):cash.minus(q.mul(p).mul(m)).minus(e.fee);fees=fees.plus(e.fee);
  }else{
   const amount=new Decimal(e.amount);
   if(e.type==='initial'){if(++initials>1||!amount.eq(100))throw new Error('Exactly one initial $100 contribution is allowed');cash=cash.plus(amount);capital=capital.plus(amount);}
   if(e.type==='rebuy'){cash=cash.plus(amount);capital=capital.plus(amount);}
   if(e.type==='withdrawal'){cash=cash.minus(amount);withdrawn=withdrawn.plus(amount);}
   if(e.type==='return'){if(amount.gt(withdrawn))throw new Error('Return exceeds competition money withdrawn');cash=cash.plus(amount);withdrawn=withdrawn.minus(amount);}
   if(e.type==='funding')cash=cash.plus(amount);
   if(e.type==='income')cash=cash.plus(amount);
   if(e.type==='fee'){cash=cash.minus(amount);fees=fees.plus(amount);}
  }
 }
 let marked=cash,complete=true;
 const holdings=[...positions.values()].filter(p=>!p.quantity.isZero()).map(p=>{
  const quote=quotes[p.instrument.id];
  const notional=quote?p.quantity.abs().mul(quote.price).mul(p.instrument.multiplier):null;
  const unrealized=quote?new Decimal(quote.price).mul(p.quantity).minus(p.cost).mul(p.instrument.multiplier):null;
  const value=p.instrument.kind==='perp'?unrealized:quote?p.quantity.mul(quote.price).mul(p.instrument.multiplier):null;
  if(value)marked=marked.plus(value);else complete=false;
  return {instrument:p.instrument,quantity:p.quantity.toString(),averageEntry:p.cost.div(p.quantity).toString(),realized:p.realized.toString(),value:value?.toString()??null,unrealized:unrealized?.toString()??null,notional:p.instrument.kind==='option'?null:notional?.toString()??null,margin:p.instrument.kind==='perp'?p.margin.toString():null,leverage:p.instrument.kind==='perp'&&notional&&p.margin.gt(0)?notional.div(p.margin).toString():null,quote:quote??null,stale:!quote||now-Date.parse(quote.asOf)>120000};
 });
 const committedMargin=[...positions.values()].reduce((sum,p)=>sum.plus(p.margin),new Decimal(0));
 const grossNotional=holdings.every(h=>h.notional!==null)?holdings.reduce((sum,h)=>sum.plus(h.notional!),new Decimal(0)):null;
 return {committedMargin:committedMargin.toString(),uncommittedCash:cash.minus(committedMargin).toString(),grossNotional:grossNotional?.toString()??null,cash:cash.toString(),capital:capital.toString(),withdrawn:withdrawn.toString(),fees:fees.toString(),equity:complete?marked.toString():null,prizeValue:complete?marked.plus(withdrawn).toString():null,rebuyRequired:complete&&holdings.every(h=>!h.stale)?marked.plus(withdrawn).lt(20):null,profit:complete?marked.plus(withdrawn).minus(capital).toString():null,holdings,complete,provisional:true};
}
