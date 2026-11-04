type History={at:string;equity:string|null;profit:string|null;stale:boolean};
const date=(s:string)=>new Date(s).toLocaleString('en-US',{timeZone:'America/Chicago',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'});
export function Chart({history,name}:{history:History[];name:string}){
 const valid=history.filter(h=>h.equity!==null);
 if(!valid.length)return <div className="chart-empty">Your chart starts with your first valuation.</div>;
 const values=valid.map(h=>Number(h.equity));const lo=Math.min(...values)-2,hi=Math.max(...values)+2;
 const start=Date.parse(history[0].at),end=Date.parse(history.at(-1)!.at);
 const x=(h:History)=>end===start?300:15+570*(Date.parse(h.at)-start)/(end-start);
 const y=(h:History)=>135-110*(Number(h.equity)-lo)/(hi-lo);
 // Stale points (markets closed or a feed paused) keep their last valuation and are drawn dashed; only missing valuations break the line.
 const paths={up:'',down:'',flat:'',stale:''};let previous:History|null=null;
 for(const h of history){
  if(h.equity===null){previous=null;continue;}
  if(previous){const delta=Number(h.equity)-Number(previous.equity);const direction=h.stale||previous.stale?'stale':delta>0?'up':delta<0?'down':'flat';paths[direction]+=`M${x(previous)},${y(previous)} L${x(h)},${y(h)} `;}
  previous=h;
 }
 return <div className="chart"><svg viewBox="0 0 600 155" role="img" aria-label={`${name}'s recorded portfolio value; green segments rise, red segments fall, gray segments are unchanged, dashed segments use last available prices; gaps indicate unavailable valuations`}><path className="chart-grid" d="M0 30H600M0 80H600M0 130H600"/>{(['up','down','flat','stale'] as const).map(direction=><path key={direction} className={`chart-line chart-${direction}`} d={paths[direction]}/>)}{valid.length===1&&<circle cx={x(valid[0])} cy={y(valid[0])} r="4" fill="currentColor"/>}</svg><div className="chart-labels"><span>{date(history[0].at)}</span><span>{history.at(-1)?.stale?'Last available prices':valid.length===1?'First valuation':date(history.at(-1)!.at)}</span></div></div>;
}
