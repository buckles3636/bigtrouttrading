/** Money rules of a competition, as decimal strings in dollars. */
export type Terms = { stake: string; rebuyBelow: string };
export type CompetitionSettings = {
  start: string;
  end: string;
  /** Bets that finish by then count at their result. The same as `end` when results after it do not count. */
  resultsUntil: string;
  timezone: string;
};
/** Shown once trading is over. Chances run from 0 to 1. */
export type WinChances = {
  players: { id: string; chance: number }[];
  /** Bets whose result is still to come. */
  open: { playerId: string; label: string; chance: number }[];
};
/** Response of GET /api/config. */
export type PublicConfig = Terms & {
  sandbox: boolean;
  mail: boolean;
  competition: CompetitionSettings;
};
