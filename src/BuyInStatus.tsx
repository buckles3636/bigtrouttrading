type BuyIn={buyInNumber?:number;rebuyRequired:boolean|null;rebuyAmount?:string|null};
export function BuyInStatus({player}:{player:BuyIn}){
 const amount=player.rebuyAmount==null?null:new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'}).format(Number(player.rebuyAmount));
 return <div className="buy-in-status"><b>Buy-in #{player.buyInNumber??'—'}</b>{player.rebuyRequired===true?<span className="negative">Rebuy due{amount?` · Add ${amount} to reach $100`:''}</span>:player.rebuyRequired===null?<span className="muted">Rebuy status awaiting fresh prices</span>:null}</div>;
}
