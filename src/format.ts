const cents=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'});
export const usd=(n:number)=>(cents.format(Math.abs(n))==='$0.00'||n>=0?'':'−')+cents.format(Math.abs(n));
export const signedUsd=(n:number)=>(cents.format(Math.abs(n))==='$0.00'?'':n>0?'+':'−')+cents.format(Math.abs(n));
export const gainClass=(n:number)=>cents.format(Math.abs(n))==='$0.00'?'muted':n>0?'positive':'negative';
export const when=(t:number)=>new Date(t).toLocaleString('en-US',{timeZone:'America/Chicago',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'});
