/**
 * `npm run migrate`: applies pending SQL migrations to the MariaDB database (DATABASE_URL) under
 * the migration lock, and resumes a file that stopped half way. The job queue is a table
 * (engine_job) created by the migrations themselves.
 *
 * `npm run migrate -- --status` only prints the status.
 *
 * `npm run migrate -- --resolve 0002:1=applied` (or `=not-applied`) answers the one question the
 * runner cannot always answer itself: a run died between sending statement 1 of migration 0002
 * and recording the answer, so did that statement take effect? Look at the database, answer,
 * and the migration goes on from there. The runner asks only when it must.
 */
import { loadConfigOrExit } from '../config/index';
import { migrate, migrationStatus, parseMigrationResolution, type MigrationResolution } from '../db/migrate';
import { redactDatabaseUrl } from '../db/pool';
import { isMainModule } from './is-main';

/** The value of `--resolve X` or `--resolve=X`, if given. */
function resolutionFrom(argv: readonly string[]): MigrationResolution | undefined {
  const at = argv.findIndex((a) => a === '--resolve' || a.startsWith('--resolve='));
  if (at === -1) return undefined;
  const arg = argv[at] as string;
  const value = arg.includes('=') && arg !== '--resolve' ? arg.slice('--resolve='.length) : argv[at + 1];
  return parseMigrationResolution(value ?? '');
}

async function main(): Promise<void> {
  const config = loadConfigOrExit();
  if (process.argv.includes('--status')) {
    const s = await migrationStatus(config.DATABASE_URL);
    console.log(`applied: ${s.applied.length}, pending: ${s.pending.length}, half applied: ${s.partial.length}, changed: ${s.changed.length}, missing: ${s.missing.length}`);
    for (const h of s.partial) {
      console.log(`  HALF APPLIED ${h.file ?? h.version}: ${h.statementsDone} of ${h.statementsTotal} statements (run npm run migrate to resume)`);
      if (h.outcomeUnknown) console.log(`    statement ${h.statementsDone + 1} was sent and its answer was never recorded: npm run migrate checks whether it took effect before going on`);
    }
    for (const p of s.pending) console.log(`  pending ${p.file}`);
    for (const o of s.outOfOrder) console.log(`  OUT OF ORDER ${o.file}: numbered below a migration that is already applied; give it the next free number`);
    for (const c of s.changed) console.log(`  CHANGED ${c.file}: put it back as it was applied`);
    for (const m of s.missing) console.log(`  MISSING file for applied version ${m}: put it back`);
    if (s.partial.length || s.changed.length || s.missing.length || s.outOfOrder.length) process.exitCode = 1;
    return;
  }
  const resolve = resolutionFrom(process.argv);
  console.log(`migrating ${redactDatabaseUrl(config.DATABASE_URL)}`);
  const res = await migrate(config.DATABASE_URL, { log: (l) => console.log(`  ${l}`), ...(resolve ? { resolve } : {}) });
  console.log(res.applied.length ? `applied ${res.applied.length} migration(s)${res.resumed.length ? ` (${res.resumed.length} resumed)` : ''}` : `nothing to apply (${res.alreadyApplied} already applied)`);
  for (const r of res.recovered) console.log(`  NOTE ${r.file} statement ${r.statement} was not sent by this run: ${r.what}. Have a look that it is as the file says.`);
}

if (isMainModule(import.meta.url, 'migrate')) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
