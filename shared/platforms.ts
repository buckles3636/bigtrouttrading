/** The apps in the platform list. */
export const PLATFORMS = [
  'Kalshi',
  'Robinhood',
  'Coinbase',
  'DraftKings',
  'Charles Schwab',
  'Fidelity',
  'Webull',
];

const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** An app's name as the platform list has it: "DRAFTKINGS Sportsbook" -> "DraftKings". */
export function platformName(shown: string): string {
  const name = shown.trim();
  const listed = PLATFORMS.find((p) => plain(name).includes(plain(p.replace('Charles ', ''))));
  return listed ?? (name.replace(/\s+sportsbook$/i, '') || name);
}
