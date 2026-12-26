/** Money rules of a competition, as decimal strings in dollars. */
export type Terms = { stake: string; rebuyBelow: string };
export type CompetitionSettings = { start: string; end: string; timezone: string };
/** Response of GET /api/config. */
export type PublicConfig = Terms & {
  sandbox: boolean;
  mail: boolean;
  competition: CompetitionSettings;
};
