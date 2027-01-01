import type { SettlementRow, TradeValue } from './components/TradeValue';
import type { HistoryPoint } from './chart-math';
import type { WinChances } from '../shared/competition';

export type Rules = { sandbox: boolean; text: string; version: string };

export type Me = {
  id: string;
  name: string;
  role: string;
  email: string | null;
  email_verified: boolean;
  /** False for an administrator who does not take part. */
  player: boolean;
};

export type Portfolio = {
  id: string;
  name: string;
  cash: string;
  capital: string;
  withdrawn: string;
  fees: string;
  equity: string | null;
  prizeValue: string | null;
  buyInNumber: number;
  rebuys: number;
  invested: string | null;
  rebuyTotal: string;
  rebuyAmount: string | null;
  rebuyRequired: boolean | null;
  profit: string | null;
  holdings: any[];
  history: HistoryPoint[];
  committedMargin?: string;
  uncommittedCash?: string;
  grossNotional?: string | null;
};

export type Pond = {
  needsRulesAcceptance: boolean;
  alpacaConfigured: boolean;
  screenshotEnabled?: boolean;
  me: Me;
  portfolios: Portfolio[];
  /** Only after the end. */
  chances?: WinChances | null;
  tape: any[];
  tapeValues?: Record<string, TradeValue>;
  settlements?: SettlementRow[];
  serverTime: string;
  scoringStatus: string;
};

export type PublicBoard = { portfolios: any[]; serverTime: string };
