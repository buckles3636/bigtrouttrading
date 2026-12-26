import type { PublicConfig } from '../shared/competition';

/** Competition settings from the server, loaded once before the app first renders. */
export let settings: PublicConfig;
export const applySettings = (value: PublicConfig) => {
  settings = value;
};
