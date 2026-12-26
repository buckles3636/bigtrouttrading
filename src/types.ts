import type { SettlementRow, TradeValue } from './components/TradeValue';
import type { HistoryPoint } from './chart-math';

export type Rules = { sandbox: boolean; text: string; version: string };

export type Me = {
  id: string;
  name: string;
  role: string;
  email: string | null;
  email_verified: boolean;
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
  backup?: { healthy: boolean; lastBackup: string | null; lastRestore: string | null };
  needsRulesAcceptance: boolean;
  alpacaConfigured: boolean;
  me: Me;
  portfolios: Portfolio[];
  tape: any[];
  tapeValues?: Record<string, TradeValue>;
  settlements?: SettlementRow[];
  serverTime: string;
  scoringStatus: string;
};

export type PublicBoard = { portfolios: any[]; serverTime: string };
