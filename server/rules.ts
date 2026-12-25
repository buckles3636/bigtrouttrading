import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {environment} from './environment.ts';
const competitionRules=readFileSync(new URL('../docs/RULES.md',import.meta.url),'utf8');
export const rulesText=environment.sandbox?'# PUBLIC SANDBOX — SIMULATED MONEY ONLY\n\nThis is a practice environment. No real prize, funding or payment obligations apply. Trading is open now. The competition rules below are shown for rehearsal only.\n\n'+competitionRules:competitionRules;
export const rulesVersion=createHash('sha256').update(rulesText).digest('hex');
// Owner decision 2026-12-25: dropping tax needs no new agreement, so acceptance of the previous rules still counts
// (competition and sandbox texts). Each player's recorded version stays the one they actually accepted.
const stillAccepted=new Set([rulesVersion,'deffd4c227c043e3a82ca58a31a225ebca49f5ec0e594461bce02fcb03a18c3c','d126888dd93ccfe843c08b6b5687c00c06f665dfadee937d994a3a442520fe85']);
export const hasConsent=(version:string|null|undefined)=>!!version&&stillAccepted.has(version);
export const schedule=environment.sandbox?{timezone:'America/Chicago',start:'2000-01-01T00:00:00Z',end:'2100-01-01T00:00:00Z'}:{timezone:'America/Chicago',start:'2026-09-29T17:00:00Z',end:'2026-12-29T18:00:00Z'};

const originalRules=readFileSync(new URL('../docs/RULES-original.md',import.meta.url),'utf8');
export const ruleArchive=[{version:rulesVersion,content:rulesText},{version:createHash('sha256').update(originalRules).digest('hex'),content:originalRules}];
