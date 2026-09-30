import test from 'node:test';
import assert from 'node:assert/strict';
import {kalshiTicker,resolveKalshi} from '../server/kalshi.ts';
test('Kalshi full links retain event identifier and ignore tracking parameters',()=>{
 assert.equal(kalshiTicker('https://kalshi.com/markets/kxhighny/weather/kxhighny-26sep29?foo=bar'),'KXHIGHNY-26SEP29');
 assert.equal(kalshiTicker('kxhighny-26sep29-t80'),'KXHIGHNY-26SEP29-T80');
 for(const input of ['https://evil.com/markets/a','https://kalshi.com.evil.com/markets/a','https://user@kalshi.com/markets/a','http://kalshi.com/markets/a','https://kalshi.com/browse'])assert.throws(()=>kalshiTicker(input));
});
test('Event links return all contracts rather than guessing an outcome',async()=>{
 const urls:string[]=[];
 const request=(async(url:any)=>{urls.push(String(url));return urls.length===1?new Response('{}',{status:404}):Response.json({markets:[{ticker:'EVENT-A',title:'Above 80',yes_sub_title:'80 degrees'},{ticker:'EVENT-B',title:'Below 80'}]});}) as typeof fetch;
 const r=await resolveKalshi('https://kalshi.com/markets/event/title/event-26',request);
 assert.equal(r.markets.length,2);assert.equal(r.markets[0].ticker,'EVENT-A');assert.ok(urls.every(u=>u.startsWith('https://external-api.kalshi.com/')));
});

test('GTA6 app link resolves nested contracts when top-level markets is empty',async()=>{
 const request=(async(url:any)=>String(url).includes('/markets/')?new Response('{}',{status:404}):Response.json({markets:[],event:{markets:[{ticker:'KXGTA6-26NOV30',title:'Before December 2026'},{ticker:'GTA6-26DEC31',title:'Before 2027'}]}})) as typeof fetch;
 const r=await resolveKalshi('https://kalshi.com/markets/kxgta6/grand-theft-auto-vi-release-date/GTA6?utm_source=kalshiapp_eventdetails',request);
 assert.deepEqual(r.markets.map((m:any)=>m.ticker),['KXGTA6-26NOV30','GTA6-26DEC31']);
});
test('Contracts present in both event response locations are deduplicated',async()=>{
 const m={ticker:'GTA6-26DEC31',title:'Before 2027'};
 const request=(async(url:any)=>String(url).includes('/markets/')?new Response('{}',{status:404}):Response.json({markets:[m],event:{markets:[m]}})) as typeof fetch;
 assert.equal((await resolveKalshi('GTA6',request)).markets.length,1);
});
