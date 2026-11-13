import {BuyInStatus} from './BuyInStatus';
import {useLayoutEffect,useRef,useState} from 'react';
import {Chart} from './PortfolioChart';
export function TickerBoard({players,serverTime,error,onClose}:{players:any[];serverTime:string;error:string;onClose:()=>void}){
 const viewport=useRef<HTMLDivElement>(null),board=useRef<HTMLDivElement>(null),exit=useRef<HTMLButtonElement>(null);
 const [fit,setFit]=useState({scale:1,width:1200});
 useLayoutEffect(()=>{
  const previous=document.body.style.overflow;document.body.style.overflow='hidden';exit.current?.focus();
  const escape=(e:KeyboardEvent)=>{if(e.key==='Escape')onClose();};document.addEventListener('keydown',escape);
  return()=>{document.body.style.overflow=previous;document.removeEventListener('keydown',escape);};
 },[onClose]);
 useLayoutEffect(()=>{
  const measure=()=>{if(!viewport.current||!board.current)return;const width=Math.max(900,viewport.current.clientWidth);const height=board.current.scrollHeight;setFit({width,scale:Math.min(1,viewport.current.clientWidth/width,viewport.current.clientHeight/Math.max(1,height))});};
  const observer=new ResizeObserver(measure);if(viewport.current)observer.observe(viewport.current);if(board.current)observer.observe(board.current);measure();return()=>observer.disconnect();
 },[]);
 return <section className="ticker-screen" aria-label="Fullscreen ticker display">
  <div className="ticker-screen-head"><div><span className="eyebrow">$TROUT · {import.meta.env.BASE_URL==='/dev/'?'SANDBOX':'COMPETITION'}</span><h1>THE WHOLE POND</h1></div><button ref={exit} className="secondary" onClick={onClose}>Exit ticker ✕</button></div>
  <div className="ticker-screen-status"><span>{players.length} PLAYERS · LIVE GRAPHS</span><span>{error?'UPDATE FAILED · Showing last received data':`Updated ${new Date(serverTime).toLocaleTimeString('en-US',{timeZone:'America/Chicago',timeZoneName:'short'})} · Refreshes every 15s`}</span></div>
  <div className="ticker-viewport" ref={viewport}><div className="ticker-board" ref={board} style={{width:fit.width,transform:`scale(${fit.scale})`,gridTemplateColumns:`repeat(${Math.min(4,Math.max(1,Math.ceil(Math.sqrt(players.length))))}, minmax(0,1fr))`}}>
   {!players.length&&<p>No players have joined yet.</p>}
   {players.map(p=><a className="ticker-player ticker-profile-link" key={p.id} href={`#player/${p.id}`} aria-label={`View all trades by ${p.name}`}>
    <div className="ticker-player-head"><h2>{p.name} ↗</h2></div><BuyInStatus player={p}/>
    <div className="ticker-player-chart"><div className="ticker-chart-title">Portfolio value · USD</div><Chart history={p.history||[]} name={p.name}/></div>
   </a>)}
  </div></div>
  <div className="ticker-screen-foot">Click a player or graph to view their trades · Provisional valuations · Esc to return</div>
 </section>;
}
