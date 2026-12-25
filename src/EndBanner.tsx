import React,{useEffect,useState} from 'react';
const end=Date.parse('2026-12-29T18:00:00Z'); // Matches schedule.end in server/rules.ts.
export function EndBanner(){
 const [now,setNow]=useState(Date.now());
 useEffect(()=>{const t=setInterval(()=>setNow(Date.now()),30000);return ()=>clearInterval(t);},[]);
 const local=new Date(end).toLocaleString('en-US',{weekday:'short',hour:'numeric',minute:'2-digit',timeZoneName:'short'}),central=/\bC[SD]T\b/.test(local);
 if(now>=end)return <div className="end-banner" role="status"><b>The competition has ended.</b><span>It closed Tuesday, December 29, 2026 at 12:00 PM Central.</span></div>;
 const minutes=Math.ceil((end-now)/60000),days=Math.floor(minutes/1440),hours=Math.floor(minutes%1440/60);
 const left=days?`${days}d ${hours}h left`:hours?`${hours}h ${minutes%60}m left`:`${minutes}m left`;
 return <div className="end-banner" role="status"><b>Competition ends Tuesday, December 29, 2026 at 12:00 PM Central</b><span>{!central&&`${local} your time · `}{left}</span></div>;
}
