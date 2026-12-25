import {db,events,quotes,settlementTimes} from './db.ts';
import {calculate,tradeBook,positionBook,type Event} from './ledger.ts';
import {coalescedCache} from './cache.ts';
import {loadBetNames,withBetNames} from './bet-names.ts';

export function groupEvents(all:Event[]){const grouped=new Map<string,Event[]>();for(const e of all){let list=grouped.get(e.userId);if(!list){list=[];grouped.set(e.userId,list);}list.push(e);}return grouped;}

// Bound returned chart points while preserving each bucket's endpoints/extrema.
// Any missing value conservatively marks its whole bucket, never bridging an omitted gap. A bucket is stale
// only when every valuation in it used last-available prices (e.g. a weekend), so overnight closes don't dash whole days.
export const historyQuery=(buckets:number,where='')=>`WITH eligible AS (
 SELECT s.* FROM snapshots s WHERE ${where} NOT EXISTS(
  SELECT 1 FROM events e WHERE e.user_id=s.user_id AND e.voided_at IS NOT NULL AND s.at>=e.published_at AND s.at<e.voided_at)
), buckets AS (
 SELECT *,ntile(${buckets}) OVER(PARTITION BY user_id ORDER BY at,id) AS bucket FROM eligible
), ranked AS (
 SELECT *,bool_or(equity IS NULL) OVER(PARTITION BY user_id,bucket) AS bucket_missing,
 bool_and(stale) OVER(PARTITION BY user_id,bucket) AS bucket_stale,
 row_number() OVER(PARTITION BY user_id,bucket ORDER BY at,id) AS first,
 row_number() OVER(PARTITION BY user_id,bucket ORDER BY at DESC,id DESC) AS last,
 row_number() OVER(PARTITION BY user_id,bucket ORDER BY equity ASC NULLS LAST,at,id) AS low,
 row_number() OVER(PARTITION BY user_id,bucket ORDER BY equity DESC NULLS LAST,at,id) AS high,
 row_number() OVER(PARTITION BY user_id,bucket ORDER BY (equity IS NULL) DESC,at,id) AS missing,
 row_number() OVER(PARTITION BY user_id,bucket ORDER BY stale DESC,at,id) AS old
 FROM buckets
) SELECT user_id,at,(CASE WHEN bucket_missing THEN NULL ELSE equity END)::text AS equity,profit::text,bucket_stale AS stale FROM ranked
 WHERE first=1 OR last=1 OR low=1 OR high=1 OR (missing=1 AND equity IS NULL) OR (old=1 AND stale)
 ORDER BY user_id,at,id`;
export const historySQL=historyQuery(120);

export const boardCache=coalescedCache(5000,async()=>{
 const [recorded,marks,people,history,settledAt]=await Promise.all([events(),quotes(),db.query('SELECT id,name FROM users ORDER BY created_at,id'),db.query(historySQL),settlementTimes()]);
 void loadBetNames(recorded);const all=withBetNames(recorded);
 const grouped=groupEvents(all),histories=new Map<string,any[]>();
 for(const {user_id,...point} of history.rows){let list=histories.get(user_id);if(!list){list=[];histories.set(user_id,list);}list.push(point);}
 const portfolios=people.rows.map(u=>({...u,...calculate(grouped.get(u.id)||[],marks),history:histories.get(u.id)||[]}));
 const books=new Map(people.rows.map(u=>[u.id as string,{...tradeBook(grouped.get(u.id)||[],marks,settledAt),positions:positionBook(grouped.get(u.id)||[],marks,settledAt)}]));
 return {all,portfolios,books,serverTime:new Date().toISOString()};
});

// Detailed single-player history for a selectable window: finer buckets, plus the last point before the window
// so the line starts at the left edge.
export const historyRanges={'1d':86400000,'7d':7*86400000,'30d':30*86400000,all:0} as const;
export async function playerHistory(userId:string,range:keyof typeof historyRanges){
 const since=historyRanges[range]?new Date(Date.now()-historyRanges[range]):new Date(0);
 const sql=`WITH h AS (${historyQuery(360,'s.user_id=$1 AND s.at>=$2 AND')})
  SELECT at,equity,stale FROM h
  UNION ALL (SELECT s.at,s.equity::text,s.stale FROM snapshots s WHERE s.user_id=$1 AND s.at<$2 AND NOT EXISTS(
   SELECT 1 FROM events e WHERE e.user_id=s.user_id AND e.voided_at IS NOT NULL AND s.at>=e.published_at AND s.at<e.voided_at) ORDER BY s.at DESC,s.id DESC LIMIT 1)
  ORDER BY at`;
 const r=await db.query(sql,[userId,since]);
 return r.rows.map(x=>({at:new Date(x.at).toISOString(),equity:x.equity,stale:x.stale}));
}
