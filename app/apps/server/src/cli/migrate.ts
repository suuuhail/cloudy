/**
 * `npm run migrate`: applies pending SQL migrations as the owner role (DATABASE_URL) under an
 * advisory lock, then installs/upgrades the pg-boss schema and queues as the worker role.
 * `npm run migrate -- --status` only prints the status.
 */
import { loadConfigOrExit } from '../config/index';
import { migrate, migrationStatus } from '../db/migrate';
import { redactDatabaseUrl } from '../db/pool';
import { installQueues } from '../engine/queues';
import { isMainModule } from './is-main';

async function main(): Promise<void> {
  const config = loadConfigOrExit();
  if (process.argv.includes('--status')) {
    const s = await migrationStatus(config.DATABASE_URL);
    console.log(`applied: ${s.applied.length}, pending: ${s.pending.length}, changed: ${s.changed.length}, missing: ${s.missing.length}`);
    for (const p of s.pending) console.log(`  pending ${p.file}`);
    for (const c of s.changed) console.log(`  CHANGED ${c.file}`);
    return;
  }
  console.log(`migrating ${redactDatabaseUrl(config.DATABASE_URL)}`);
  const res = await migrate(config.DATABASE_URL, { log: (l) => console.log(`  ${l}`) });
  console.log(res.applied.length ? `applied ${res.applied.length} migration(s)` : `nothing to apply (${res.alreadyApplied} already applied)`);
  await installQueues(config.WORKER_DATABASE_URL);
  console.log('pg-boss schema and queues are current');
}

if (isMainModule(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
