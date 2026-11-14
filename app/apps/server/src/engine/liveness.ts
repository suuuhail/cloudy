/**
 * "Is that worker still alive?", answered by the database server.
 *
 * More than one engine process can run on one database (several copies of the app, a cron run
 * that overlaps the next). A process that starts must put back the prepare/commit jobs of workers
 * that died, at once (engine.md §13.6), but it must leave alone the job a live worker is running:
 * running it a second time breaks the per-channel commit cap (§6) and does prepare work twice.
 *
 * Each engine holds a named lock `cloudy:<database>:worker.<its worker id>` on a connection of its
 * own for as long as it claims or runs jobs. The server frees a named lock the moment its
 * connection ends, so a free lock proves the worker is gone: no clock, no timeout to tune. The
 * same proof serves a media conversion (`rendition.<id>`).
 *
 * This only decides who may take a job back early. It is never the reason something is sent or
 * not sent: the attempt ledger (I1-I5) decides that, whoever runs the job.
 */
import { sql, type Kysely } from 'kysely';
import { withNamedLock, type DB } from '../db/index';

/** The lock purpose of a worker id (`<lane>:<pid>:<8 hex>`): lower case, ':' written as '.'. */
export function workerLockPurpose(workerId: string): string {
  return `worker.${workerId.toLowerCase().replace(/[^a-z0-9_.-]/g, '.')}`.slice(0, 64);
}

/** The lock purpose of a rendition being converted. */
export function renditionLockPurpose(renditionId: string): string {
  return `rendition.${renditionId.toLowerCase().replace(/[^a-z0-9_.-]/g, '.')}`.slice(0, 64);
}

export interface HeldLock {
  /** True once the lock's connection was lost: others may now take this holder for dead. */
  readonly lost: boolean;
  /** Gives the lock back. Safe to call twice. */
  release(): Promise<void>;
}

/**
 * Takes the lock `purpose` and keeps it until `release()`. Null when another session holds it.
 * Throws when the lock's connection cannot be opened.
 */
export function holdLock(db: Kysely<DB>, purpose: string): Promise<HeldLock | null> {
  return new Promise<HeldLock | null>((resolve, reject) => {
    let letGo: () => void = () => undefined;
    const released = new Promise<void>((r) => {
      letGo = r;
    });
    const done = withNamedLock(db, purpose, async (lock) => {
      const lostNow = new Promise<void>((r) => {
        if (lock.signal.aborted) r();
        else lock.signal.addEventListener('abort', () => r(), { once: true });
      });
      resolve({
        get lost() {
          return lock.lost;
        },
        async release() {
          letGo();
          await done.catch(() => undefined);
        },
      });
      await Promise.race([released, lostNow]);
    });
    done.then((r) => {
      if (!r.acquired) resolve(null);
    }, reject);
  });
}

/**
 * True when some session holds the lock `purpose` of this database. One plain read on a pooled
 * connection; the name is built the way `withNamedLock` builds it.
 */
export async function lockIsHeld(db: Kysely<DB>, purpose: string): Promise<boolean> {
  const r = await sql<{ holder: number | string | null }>`
    select is_used_lock(concat('cloudy:', if(@@lower_case_table_names = 0, database(), lower(database())), ':', ${purpose})) as holder`.execute(db);
  const holder = r.rows[0]?.holder;
  return holder !== null && holder !== undefined;
}

/** True when the engine worker `workerId` holds its liveness lock. */
export function workerIsAlive(db: Kysely<DB>, workerId: string): Promise<boolean> {
  return lockIsHeld(db, workerLockPurpose(workerId));
}
