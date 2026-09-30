import {alpacaQuote,alpacaConfig} from '../server/alpaca.ts';
import type {Instrument} from '../server/ledger.ts';
if(!alpacaConfig())throw new Error('Alpaca is not configured');
const probes:Instrument[]=[{id:'probe-stock',label:'AAPL',kind:'stock',multiplier:'1',currency:'USD',provider:'alpaca',providerId:'AAPL'},{id:'probe-option',label:'AAPL December 250 call',kind:'option',multiplier:'100',currency:'USD',provider:'alpaca',providerId:'AAPL261218C00250000',expiry:'2026-12-18',strike:'250',optionType:'call'}];
let failed=false;for(const i of probes){try{const q=await alpacaQuote(i);console.log(JSON.stringify({instrument:i.providerId,source:q.source,asOf:q.asOf,validPrice:true}));}catch(e){failed=true;console.log(JSON.stringify({instrument:i.providerId,error:(e as Error).message}));}}
if(failed)process.exitCode=1;
