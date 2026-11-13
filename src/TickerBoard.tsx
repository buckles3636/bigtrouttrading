import {BuyInStatus} from './BuyInStatus';
import {useLayoutEffect,useRef,useState} from 'react';
import {Chart} from './PortfolioChart';
export function TickerBoard({players,serverTime,error,onClose}:{players:any[];serverTime:string;error:string;onClose:()=>void}){
 const viewport=useRef<HTMLDivElement>(null),board=useRef<HTMLDivElement>(null),exit=useRef<HTMLButtonElement>(null);
 const [fit,setFit]=useState({scale:1,width:1200});
 // Phones: one player per screen in a swipeable, snap-scrolling carousel instead of a shrunken grid.
 const [mobile,setMobile]=useState(()=>window.matchMedia('(max-width: 700px)').matches),[current,setCurrent]=useState(0);
 useLayoutEffect(()=>{const q=window.matchMedia('(max-width: 700px)');const change=()=>setMobile(q.matches);q.addEventListener('change',change);return()=>q.removeEventListener('change',change);},[]);
 const go=(i:number)=>{const el=board.current;if(!el)return;const n=Math.max(0,Math.min(players.length-1,i));el.scrollTo({left:n*el.clientWidth,behavior:'smooth'});};
 const onScroll=()=>{const el=board.current;if(el&&el.clientWidth)setCurrent(Math.round(el.scrollLeft/el.clientWidth));};
 useLayoutEffect(()=>{
  const previous=document.body.style.overflow;document.body.style.overflow='hidden';exit.current?.focus();
  const escape=(e:KeyboardEvent)=>{if(e.key==='Escape')onClose();};document.addEventListener('keydown',escape);
  return()=>{document.body.style.overflow=previous;document.removeEventListener('keydown',escape);};
 },[onClose]);
 useLayoutEffect(()=>{
  const measure=()=>{if(mobile||!viewport.current||!board.current)return;const width=Math.max(900,viewport.current.clientWidth);const height=board.current.scrollHeight;setFit({width,scale:Math.min(1,viewport.current.clientWidth/width,viewport.current.clientHeight/Math.max(1,height))});};
  const observer=new ResizeObserver(measure);if(viewport.current)observer.observe(viewport.current);if(board.current)observer.observe(board.current);measure();return()=>observer.disconnect();
 },[mobile]);
 return <section className="ticker-screen" aria-label="Fullscreen ticker display">
  <div className="ticker-screen-head"><div><span className="eyebrow">$TROUT · {import.meta.env.BASE_URL==='/dev/'?'SANDBOX':'COMPETITION'}</span><h1>THE WHOLE POND</h1></div><button ref={exit} className="secondary" onClick={onClose}>Exit ticker ✕</button></div>
  <div className="ticker-screen-status"><span>{players.length} PLAYERS · LIVE GRAPHS</span><span>{error?'UPDATE FAILED · Showing last received data':`Updated ${new Date(serverTime).toLocaleTimeString('en-US',{timeZone:'America/Chicago',timeZoneName:'short'})} · Refreshes every 15s`}</span></div>
  {mobile&&players.length>1&&<div className="ticker-carousel-nav"><button className="secondary" onClick={()=>go(current-1)} disabled={current<=0} aria-label="Previous player">←</button><span aria-live="polite">{Math.min(current+1,players.length)} / {players.length} · swipe for more</span><button className="secondary" onClick={()=>go(current+1)} disabled={current>=players.length-1} aria-label="Next player">→</button></div>}
  <div className="ticker-viewport" ref={viewport}><div className={mobile?'ticker-board ticker-carousel':'ticker-board'} ref={board} onScroll={mobile?onScroll:undefined} style={mobile?undefined:{width:fit.width,transform:`scale(${fit.scale})`,gridTemplateColumns:`repeat(${Math.min(4,Math.max(1,Math.ceil(Math.sqrt(players.length))))}, minmax(0,1fr))`}}>
   {!players.length&&<p>No players have joined yet.</p>}
   {players.map(p=><a className="ticker-player ticker-profile-link" key={p.id} href={`#player/${p.id}`} aria-label={`View all trades by ${p.name}`}>
    <div className="ticker-player-head"><h2>{p.name} ↗</h2></div><BuyInStatus player={p}/>
    <div className="ticker-player-chart"><div className="ticker-chart-title">Portfolio value · USD</div><Chart history={p.history||[]} name={p.name}/></div>
   </a>)}
  </div></div>
  <div className="ticker-screen-foot">Click a player or graph to view their trades · Provisional valuations · Esc to return</div>
 </section>;
}
