import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {calculate,type Event,type Quote} from './ledger.ts';
import {schedule} from './rules.ts';

// Call only inside the transaction holding advisory lock 20260929, after reading
// the latest events on that same connection. The persisted rebuy prevents retries
// and later price recoveries from removing or duplicating the contribution.
export async function automaticRebuy(client:Pick<PoolClient,'query'>,userId:string,events:Event[],marks:Record<string,Quote>,now=Date.now()){
 const before=calculate(events,marks,now);
 if(now<Date.parse(schedule.start)||now>=Date.parse(schedule.end)||!events.some(e=>!e.voidedAt&&e.data.type==='initial')||before.rebuyRequired!==true)return before;
 const data={type:'rebuy' as const,amount:before.rebuyAmount!,note:`Automatic rebuy: total competition value $${before.prizeValue} fell below $20; cash added to restore $100. Assumed deposited under the competition agreement.`};
 const id=randomUUID();
 const result=await client.query('INSERT INTO events(id,user_id,request_id,data) VALUES($1,$2,$3,$4) RETURNING published_at',[id,userId,randomUUID(),data]);
 events.push({id,userId,publishedAt:result.rows[0].published_at.toISOString(),data});
 return calculate(events,marks,now);
}
