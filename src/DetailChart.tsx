import {useEffect,useRef,useState} from 'react';
// Large portfolio chart for a player's profile with a selectable time window and hover readout.
type Point={at:string;equity:string|null;stale:boolean};
const ranges=[['1d','24H'],['7d','7D'],['30d','30D'],['all','ALL']] as const;
const usd=(n:number)=>new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:2,maximumFractionDigits:2}).format(n);
const when=(s:string|number,long=true)=>new Date(s).toLocaleString('en-US',{timeZone:'America/Chicago',month:'short',day:'numeric',...(long?{hour:'numeric',minute:'2-digit'}:{})});
const W=900,H=320,L=70,R=16,T=16,B=36;

export function DetailChart({id,name,api}:{id:string;name:string;api:(path:string)=>Promise<any>}){
 const [range,setRange]=useState<typeof ranges[number][0]>('all'),[points,setPoints]=useState<Point[]|null>(null),[error,setError]=useState(''),[hover,setHover]=useState<number|null>(null);
 const svg=useRef<SVGSVGElement>(null);
 useEffect(()=>{let live=true;setError('');setHover(null);
  api(`public-profiles/${encodeURIComponent(id)}/history?range=${range}`).then(d=>{if(live)setPoints(d.history);}).catch(e=>{if(live)setError((e as Error).message);});
  return()=>{live=false;};},[id,range]);
 const valid=(points||[]).filter(p=>p.equity!==null);
 // Clamp the window start to the selected range; the API adds the last point before it as the line's anchor.
 const end=Date.now(),span={'1d':864e5,'7d':6048e5,'30d':2592e6,all:0}[range];
 const start=span?end-span:valid.length?Date.parse(valid[0].at):end-864e5;
 const values=valid.map(p=>Number(p.equity));
 const lo0=values.length?Math.min(...values):0,hi0=values.length?Math.max(...values):1,pad=Math.max((hi0-lo0)*0.08,1);
 const lo=lo0-pad,hi=hi0+pad;
 const x=(t:number)=>L+(W-L-R)*Math.max(0,(t-start))/Math.max(1,end-start);
 const y=(v:number)=>T+(H-T-B)*(1-(v-lo)/(hi-lo));
 const paths={up:'',down:'',flat:'',stale:''};
 let prev:Point|null=null;
 for(const p of points||[]){
  if(p.equity===null){prev=null;continue;}
  if(prev){const d=Number(p.equity)-Number(prev.equity);const k=p.stale||prev.stale?'stale':d>0?'up':d<0?'down':'flat';paths[k]+=`M${x(Date.parse(prev.at)).toFixed(1)},${y(Number(prev.equity)).toFixed(1)} L${x(Date.parse(p.at)).toFixed(1)},${y(Number(p.equity)).toFixed(1)} `;}
  prev=p;
 }
 const inWindow=valid.filter(p=>Date.parse(p.at)>=start);
 const first=valid.length?Number(valid[0].equity):null,last=valid.length?Number(valid.at(-1)!.equity):null;
 const change=first!==null&&last!==null?last-first:null,pct=change!==null&&first?change/first*100:null;
 const high=inWindow.length?Math.max(...inWindow.map(p=>Number(p.equity))):null,low=inWindow.length?Math.min(...inWindow.map(p=>Number(p.equity))):null;
 function move(e:React.PointerEvent<SVGSVGElement>){
  if(!svg.current||!valid.length)return;
  const box=svg.current.getBoundingClientRect(),px=(e.clientX-box.left)/box.width*W;
  let best=0,dist=Infinity;valid.forEach((p,i)=>{const d=Math.abs(x(Date.parse(p.at))-px);if(d<dist){dist=d;best=i;}});
  setHover(best);
 }
 const h=hover===null?null:valid[hover];
 const ticks=[0,0.5,1].map(f=>lo+pad+(hi0-lo0)*f);
 return <section className="panel detail-chart">
  <div className="section-title"><div><div className="eyebrow">PORTFOLIO VALUE · USD</div><h2>{last!==null?usd(last):'—'}{change!==null&&<small className={change>0?'positive':change<0?'negative':'muted'}> {change>=0?'+':'−'}{usd(Math.abs(change))}{pct!==null&&` (${pct>=0?'+':''}${pct.toFixed(2)}%)`} · {range==='all'?'all time':ranges.find(r=>r[0]===range)![1]}</small>}</h2></div>
   <div className="range-buttons" role="group" aria-label="Time window">{ranges.map(([k,l])=><button key={k} className={range===k?'active':''} aria-pressed={range===k} onClick={()=>setRange(k)}>{l}</button>)}</div></div>
  {error&&<p className="notice error" role="alert">{error}</p>}
  {!points&&!error&&<p role="status">Loading chart…</p>}
  {points&&!valid.length&&<p className="muted">No valuations in this window yet.</p>}
  {points&&valid.length>0&&<div className="detail-chart-body">
   <svg ref={svg} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${name}'s portfolio value over the selected window; dashed segments use last available prices`} onPointerMove={move} onPointerLeave={()=>setHover(null)}>
    {ticks.map(v=><g key={v}><path className="chart-grid" d={`M${L} ${y(v).toFixed(1)}H${W-R}`}/><text className="axis" x={L-8} y={y(v)+4} textAnchor="end">{usd(v)}</text></g>)}
    <text className="axis" x={L} y={H-10}>{when(start,range!=='all')}</text><text className="axis" x={W-R} y={H-10} textAnchor="end">{when(end)}</text>
    {(['up','down','flat','stale'] as const).map(k=><path key={k} className={`chart-line chart-${k}`} d={paths[k]}/>)}
    {valid.length===1&&<circle cx={x(Date.parse(valid[0].at))} cy={y(values[0])} r="4" fill="currentColor"/>}
    {h&&<g className="hover"><path d={`M${x(Date.parse(h.at)).toFixed(1)} ${T}V${H-B}`}/><circle cx={x(Date.parse(h.at))} cy={y(Number(h.equity))} r="4"/></g>}
   </svg>
   <div className="detail-chart-readout">{h?<><b>{usd(Number(h.equity))}</b><span>{when(h.at)}{h.stale?' · last available prices':''}</span></>:<span className="muted">Hover or drag across the chart for exact values</span>}</div>
   <div className="detail-chart-stats"><span>High <b>{high!==null?usd(high):'—'}</b></span><span>Low <b>{low!==null?usd(low):'—'}</b></span><span>Points <b>{inWindow.length}</b></span></div>
  </div>}
 </section>;
}
