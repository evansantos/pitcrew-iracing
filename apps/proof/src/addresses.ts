/**
 * Fixed ports, away from `pnpm dev` (3000 and 3001). The web app inlines its
 * API address at build time, so the port can't be picked per run. The root
 * `proof` script builds with the same address.
 */
export const WEB_PORT = 43100;
export const API_PORT = 43101;
export const WEB_URL = `http://localhost:${WEB_PORT}`;
export const API_URL = `http://localhost:${API_PORT}`;
/** Held by the run whose turn it is on this machine. See `takeTurn`. */
export const TURN_PORT = 43102;
