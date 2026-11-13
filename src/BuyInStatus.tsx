type BuyIn={prizeValue?:string|null;equity?:string|null;uncommittedCash?:string|null;invested?:string|null;profit?:string|null;rebuys?:number;buyInNumber?:number};
const money=(amount:string|number|null|undefined)=>amount==null?'Awaiting price':new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'}).format(Number(amount));
// Portfolio value = Cash (uninvested; excludes perp margin) + Invested (market value of positions, or perp margin + unrealized P&L).
// Leverage rule: one position's margin (notional ÷ leverage) must be strictly under total competition value
// (prizeValue, incl. retained withdrawals). 10× is the most Coinbase US perpetual futures (the site's leveraged product) offer.
const MAX_LEVERAGE=10;
// Gained/Lost = value (plus retained withdrawals) minus all money put in, including rebuys.
export function BuyInStatus({player}:{player:BuyIn}){
 // Rule: notional ÷ leverage must be STRICTLY LESS than total competition value; equality fails ($100 → $1,000 at 10× fails, $900 passes).
 const limit=player.prizeValue==null?null:Number(player.prizeValue);
 const rebuys=player.rebuys??(player.buyInNumber==null?null:player.buyInNumber-1);
 const gained=player.profit==null?null:Number(player.profit);
 const cash=player.uncommittedCash==null?null:Number(player.uncommittedCash),invested=player.invested==null?null:Number(player.invested);
 // Bar shares use only the positive parts; a negative side (e.g. an underwater perp) shows as 0% with its signed amount in the legend.
 const total=cash==null||invested==null?0:Math.max(0,cash)+Math.max(0,invested);
 const share=(n:number|null)=>total>0&&n!=null?Math.round(Math.max(0,n)/total*100):null;
 const investedShare=share(invested),cashShare=investedShare==null?null:100-investedShare;
 return <div className="buy-in-status">
  <span>Portfolio value: <b>{money(player.equity)}</b></span>
  <div className="allocation">
   <div className="allocation-bar" role="img" aria-label={investedShare==null?'Cash and invested split unavailable':`${investedShare}% invested, ${cashShare}% cash`}>{investedShare!=null&&<><i className="allocation-invested" style={{width:`${investedShare}%`}}/><i className="allocation-cash" style={{width:`${cashShare}%`}}/></>}</div>
   <div className="allocation-legend"><span><i className="allocation-invested"/>Invested <b className={invested!=null&&invested<0?'negative':''}>{money(invested)}</b>{investedShare!=null&&<em> {investedShare}%</em>}</span><span><i className="allocation-cash"/>Cash <b className={cash!=null&&cash<0?'negative':''}>{money(cash)}</b>{cashShare!=null&&<em> {cashShare}%</em>}</span></div>
  </div>
  <span className="buying-power">Can invest: <b>{money(cash==null?null:Math.max(0,cash))}</b> cash</span>
  <span className="buying-power">Leverage limit: margin must stay under <b>{money(limit)}</b> per position{limit!=null&&<> · at {MAX_LEVERAGE}×, a position under <b>{money(limit*MAX_LEVERAGE)}</b></>}</span>
  <span>Gained/Lost: <b className={gained==null?'':gained<0?'negative':'positive'}>{gained!=null&&gained>0?'+':''}{money(player.profit)}</b></span>
  <span>Rebuys: <b>{rebuys??'—'}</b></span>
 </div>;
}
