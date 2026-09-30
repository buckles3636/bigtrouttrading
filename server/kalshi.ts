export function kalshiTicker(input:string){
 const value=input.trim();
 if(/^[A-Za-z0-9_-]{1,140}$/.test(value))return value.toUpperCase();
 let url:URL;try{url=new URL(value);}catch{throw new Error('Paste a full Kalshi market link or contract ticker');}
 if(url.protocol!=='https:'||!['kalshi.com','www.kalshi.com'].includes(url.hostname)||url.port||url.username||url.password)throw new Error('Use an https://kalshi.com/markets/ link');
 const parts=url.pathname.split('/').filter(Boolean);
 if(parts[0]!=='markets'||parts.length<2)throw new Error('Open the market on Kalshi and copy its full link');
 const ticker=parts.at(-1)!;
 if(!/^[A-Za-z0-9_-]{1,140}$/.test(ticker))throw new Error('This Kalshi link does not contain a valid market identifier');
 return ticker.toUpperCase();
}
export async function resolveKalshi(input:string,request:typeof fetch=fetch){
 const ticker=kalshiTicker(input);
 async function get(path:string){const r=await request('https://external-api.kalshi.com/trade-api/v2/'+path,{signal:AbortSignal.timeout(10000),redirect:'error'});if(r.status===404)return null;if(!r.ok)throw new Error('Kalshi is unavailable. Try again shortly.');return r.json() as Promise<any>;}
 const direct=await get('markets/'+encodeURIComponent(ticker));
 const event=direct?.market?null:await get('events/'+encodeURIComponent(ticker)+'?with_nested_markets=true');
 const markets=direct?.market?[direct.market]:[...(event?.markets??[]),...(event?.event?.markets??[])];
 const unique=[...new Map(markets.map((m:any)=>[m.ticker,m])).values()] as any[];
 const choices=unique.filter((m:any)=>/^[A-Za-z0-9_-]{1,140}$/.test(m.ticker)).map((m:any)=>({ticker:m.ticker.toUpperCase(),label:[m.title,m.yes_sub_title||m.subtitle].filter(Boolean).join(' — ')}));
 if(!choices.length)throw new Error('No contracts found. Copy the full event link from Kalshi or enter the exact contract ticker.');
 return {markets:choices};
}
