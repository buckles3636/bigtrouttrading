import {useLayoutEffect,useRef,useState} from 'react';
import {Chart} from './PortfolioChart';
const money=(value:unknown)=>value==null?'Awaiting price':new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:2}).format(Number(value));
const price=(value:unknown)=>value==null?'—':new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:10}).format(Number(value));
export function TickerBoard({players,serverTime,error,onClose,publicView=false}:{publicView?:boolean;players:any[];serverTime:string;error:string;onClose:()=>void}){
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
 const totalPositions=players.reduce((n,p)=>n+p.holdings.length,0);
 return <section className="ticker-screen" aria-label="Fullscreen ticker display">
  <div className="ticker-screen-head"><div><span className="eyebrow">$TROUT · {import.meta.env.BASE_URL==='/dev/'?'SANDBOX':'COMPETITION'}</span><h1>THE WHOLE POND</h1></div><button ref={exit} className="secondary" onClick={onClose}>Exit ticker ✕</button></div>
  <div className="ticker-screen-status"><span>{players.length} PLAYERS · {totalPositions} OPEN POSITIONS</span><span>{error?'UPDATE FAILED · Showing last received data':`Updated ${new Date(serverTime).toLocaleTimeString('en-US',{timeZone:'America/Chicago',timeZoneName:'short'})} · Refreshes every 15s`}</span></div>
  <div className="ticker-viewport" ref={viewport}><div className="ticker-board" ref={board} style={{width:fit.width,transform:`scale(${fit.scale})`,gridTemplateColumns:`repeat(${Math.min(4,Math.max(1,Math.ceil(Math.sqrt(players.length))))}, minmax(0,1fr))`}}>
   {!players.length&&<p>No players have joined yet.</p>}
   {players.map(p=><article className="ticker-player" key={p.id}><div className="ticker-player-head"><h2>{p.name}</h2>{!publicView&&<strong>{money(p.equity)}</strong>}</div>{!publicView&&<div className="ticker-player-totals"><span>Pre-tax P&L <b className={Number(p.profit)<0?'negative':'positive'}>{money(p.profit)}</b></span><span>Cash {money(p.cash)} · Retained {money(p.withdrawn)}</span></div>}
    <div className="ticker-player-chart"><div className="ticker-chart-title">Portfolio value · USD</div><Chart history={p.history||[]} name={p.name}/></div>
    {publicView?<div className="public-position-list">{p.holdings.length?p.holdings.map((h:any)=><div key={h.instrument.id}><b>{h.instrument.label}</b><small>{Number(h.quantity)<0?'SHORT':'LONG'} {String(h.quantity).replace(/^-/,'')} {h.instrument.outcome?.toUpperCase()}</small></div>):<p>No open positions</p>}</div>:p.holdings.length?<table><thead><tr><th>Position / quantity</th><th>Price</th><th>Value / P&L</th></tr></thead><tbody>{p.holdings.map((h:any)=><tr key={h.instrument.id}><td><b>{h.instrument.label}</b><small>{Number(h.quantity)<0?'SHORT':'LONG'} {String(h.quantity).replace(/^-/,'')} {h.instrument.outcome?.toUpperCase()} {['option','perp'].includes(h.instrument.kind)?` · ×${h.instrument.multiplier}`:''}</small></td><td>{price(h.quote?.price)}<small className={h.stale?'ticker-stale':''}>{!h.quote?'NO PRICE':h.stale?'STALE PRICE':h.quote.quality==='manual'?'MANUAL':'MARKET'}</small></td><td>{money(h.value)}{h.instrument.kind==='perp'&&<small>P&amp;L value · Notional {money(h.notional)}<br/>Margin {money(h.margin)} · {h.leverage?Number(h.leverage).toFixed(2):'—'}×</small>}<small className={Number(h.unrealized)<0?'negative':'positive'}>{money(h.unrealized)}</small></td></tr>)}</tbody></table>:<p className="ticker-cash">No open positions · Holding cash</p>}
   </article>)}
  </div></div>
  <div className="ticker-screen-foot">{publicView?'Public graphs and positions · Provisional valuations · Esc to return':'All positions fit to screen · Pre-tax, provisional valuations · P&L beside each position is unrealized · Esc to return'}</div>
 </section>;
}
