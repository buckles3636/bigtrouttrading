import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {environment} from './environment.ts';
const competitionRules=readFileSync(new URL('../docs/RULES.md',import.meta.url),'utf8');
export const rulesText=environment.sandbox?'# PUBLIC SANDBOX — SIMULATED MONEY ONLY\n\nThis is a practice environment. No real prize, funding or payment obligations apply. Trading is open now. The competition rules below are shown for rehearsal only.\n\n'+competitionRules:competitionRules;
export const rulesVersion=createHash('sha256').update(rulesText).digest('hex');
export const schedule=environment.sandbox?{timezone:'America/Chicago',start:'2000-01-01T00:00:00Z',end:'2100-01-01T00:00:00Z'}:{timezone:'America/Chicago',start:'2026-09-29T17:00:00Z',end:'2026-12-29T18:00:00Z'};

const originalRules=readFileSync(new URL('../docs/RULES-original.md',import.meta.url),'utf8');
export const ruleArchive=[{version:rulesVersion,content:rulesText},{version:createHash('sha256').update(originalRules).digest('hex'),content:originalRules}];
