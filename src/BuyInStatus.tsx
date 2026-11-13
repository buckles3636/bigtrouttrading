type BuyIn={equity?:string|null;profit?:string|null;rebuys?:number;buyInNumber?:number};
const money=(amount:string|null|undefined)=>amount==null?'Awaiting price':new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'}).format(Number(amount));
// Portfolio value = cash + live value of positions. Gained/Lost = value (plus retained withdrawals) minus all money put in, including rebuys.
export function BuyInStatus({player}:{player:BuyIn}){
 const rebuys=player.rebuys??(player.buyInNumber==null?null:player.buyInNumber-1);
 const gained=player.profit==null?null:Number(player.profit);
 return <div className="buy-in-status"><span>Portfolio value: <b>{money(player.equity)}</b></span><span>Gained/Lost: <b className={gained==null?'':gained<0?'negative':'positive'}>{gained!=null&&gained>0?'+':''}{money(player.profit)}</b></span><span>Rebuys: <b>{rebuys??'—'}</b></span></div>;
}
