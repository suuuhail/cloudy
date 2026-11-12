/**
 * Connector helpers added by the connectors builder (new files only; not re-exported from the
 * package root). Import as `@cloudclipp/shared/connectors-extra/index`.
 *
 * - lookup.ts           reconcile-by-lookup timing (+60 s / +5 min reads) and fingerprint normalisation
 * - time.ts             calendar-day quota windows (YouTube resets at Pacific midnight)
 * - setup.ts            per-connector setup requirements (public media URL, pinned API version)
 */
export * from './lookup';
export * from './time';
export * from './setup';
