/**
 * @cloudclipp/shared: used by server and web.
 *
 * - states.ts     delivery states, the transition table, canTransition(), allowedActions()
 * - ledger.ts     attempt outcomes, error kinds and other closed value sets
 * - text.ts       caption / title counting helpers
 * - media.ts      media probe summaries (asset.probe)
 * - platforms/    per-platform data (post types, limits, media rules, settings schemas)
 * - guest.ts      the guest demo's limits and messages (ADR 0023)
 * - api/          zod request/response schemas for every endpoint + the endpoint table
 */
export * from './states';
export * from './ledger';
export * from './text';
export * from './media';
export * from './platforms/index';
export * from './guest';
export * from './api/index';
