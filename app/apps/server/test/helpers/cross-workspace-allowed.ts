/**
 * The allow-list of the workspace-filter proof (see ./workspace-filter.ts).
 *
 * Every `acrossWorkspaces({ reason, tables }, …)` call in src/ is listed here, one entry per
 * call: the file it is in (relative to apps/server/src, forward slashes), the `reason` and the
 * `tables` exactly as the call writes them, how many statements it covers, and why it is right
 * for that code to look across workspaces.
 *
 * Two things hold the list to the source:
 * - a test (test/integration/review-rls.test.ts) reads every call in src/ and compares file,
 *   reason, tables and statements with this list, so a new exemption cannot arrive, and an
 *   existing one cannot widen, without a line here that a reviewer sees;
 * - at run time the check itself refuses an exemption whose reason and tables are not listed
 *   here (a test's own exemption gives a reason that starts with `test:`).
 */
import type { WorkspaceScopedTable } from '../../src/db/index';

export interface AllowedCrossWorkspaceUse {
  /** Path under apps/server/src. */
  file: string;
  /** The `reason` of the call, word for word. */
  reason: string;
  /** The `tables` of the call. */
  tables: readonly WorkspaceScopedTable[];
  /** The `statements` of the call (1 when the call does not say). */
  statements: number;
  /** Why this code may read or change rows of every workspace. */
  why: string;
}

export const CROSS_WORKSPACE_ALLOWED: readonly AllowedCrossWorkspaceUse[] = [
  {
    file: 'auth/workspace.ts',
    reason: 'sign-in: finds the workspace of the signed-in user by their user id',
    tables: ['member'],
    statements: 1,
    why: 'findMembership(): this lookup is how a request learns its workspace, so it cannot name one. It is keyed by the user id of the verified session and returns only that user’s own membership (test/integration/membership.test.ts).',
  },
  {
    file: 'auth/workspace.ts',
    reason: 'owner bootstrap: looks for a workspace the user already belongs to, by their user id',
    tables: ['member'],
    statements: 1,
    why: 'ensureOwnerWorkspace(): before it creates a workspace for a new owner it asks whether the user already has one. No workspace is known yet; the read is keyed by the user id and runs under a lock on that user’s own row.',
  },
  {
    file: 'events/projector.ts',
    reason: 'projector: reads the new events of every workspace from the outbox, in seq order',
    tables: ['event'],
    statements: 1,
    why: 'projectPendingEvents(): one projector turns the events of the whole install into notifications, in outbox order. Every later statement of the run names the workspaces of the events it read, and a notification is written with its event’s own workspace id.',
  },
  {
    file: 'cli/doctor.ts',
    reason: 'doctor on the command line: counts the YouTube app credentials of the whole install (one owner)',
    tables: ['app_credential'],
    statements: 1,
    why: '`npm run doctor` on the command line has no signed-in workspace: it counts the YouTube app credentials of the whole install (one owner). GET /api/doctor passes its own count for the signed-in workspace instead.',
  },
  {
    file: 'engine/queues.ts',
    reason: 'job queue: a worker takes the due jobs of every workspace',
    tables: ['queue_job'],
    statements: 1,
    why: 'claimTasks(): the engine and media workers serve the whole install, so the claim (SELECT … FOR UPDATE SKIP LOCKED) reads the due queue_job rows of any workspace. Each job carries its workspace id, and its handler filters by it.',
  },
  {
    file: 'engine/queues.ts',
    reason: 'job queue: a worker claims the due prepare and commit jobs of every workspace',
    tables: ['engine_job'],
    statements: 1,
    why: 'claimDeliveryJobs(): the engine worker serves the whole install, so the claim (SELECT … FOR UPDATE SKIP LOCKED) reads the due engine_job rows of any workspace. The claimed job carries its workspace id, and the handler filters by it.',
  },
  {
    file: 'engine/queues.ts',
    reason: 'job queue: a worker asks which queues have due jobs, in any workspace',
    tables: ['queue_job', 'engine_job'],
    statements: 1,
    why: 'dueQueues(): one read before claiming that returns queue names only (no row of any workspace leaves it), so an idle worker costs one statement per poll instead of a transaction per queue.',
  },
  {
    file: 'engine/dispatcher.ts',
    reason: 'dispatcher: finds the deliveries of every workspace that are past their lateness',
    tables: ['delivery'],
    statements: 1,
    why: 'latenessScan(): one engine serves the whole install, so the scan for late deliveries cannot name a workspace. It returns ids and workspace ids only; every delivery is then loaded, locked and changed with its own workspace id.',
  },
  {
    file: 'engine/dispatcher.ts',
    reason: 'dispatcher: finds the paused deliveries of every workspace whose channel was reconnected',
    tables: ['delivery', 'channel'],
    statements: 1,
    why: 'reconnectScan(): the scan for paused deliveries on a healthy channel covers the whole install; the join carries workspace_id, so a delivery only meets a channel of its own workspace. Each resume then names the delivery’s workspace.',
  },
  {
    file: 'engine/dispatcher.ts',
    reason: 'dispatcher: finds the due timers of every workspace',
    tables: ['engine_timer'],
    statements: 1,
    why: 'fireTimers(): due timers of the whole install, ids and workspace ids only. Each timer is then claimed in its own transaction by (workspace_id, id), and its job carries the workspace id.',
  },
  {
    file: 'engine/dispatcher.ts',
    reason: 'dispatcher: finds the deliveries of every workspace that are due for a prepare job',
    tables: ['delivery', 'engine_job'],
    statements: 1,
    why: 'candidates(): the round-robin across workspaces (engine.md §6) is a ranking over all of them, so it must read them together. The job lookup is tied to the delivery’s own workspace. Each claim then locks its delivery by (workspace_id, id).',
  },
  {
    file: 'engine/dispatcher.ts',
    reason: 'dispatcher: finds the deliveries of every workspace that are due for a commit job, under the commit caps',
    tables: ['delivery', 'engine_job'],
    statements: 1,
    why: 'commitCandidates(): the per-channel and per-workspace commit caps and the round-robin (engine.md §6, I8) are computed over the whole install in one statement. Each claim then locks its delivery by (workspace_id, id).',
  },
  {
    file: 'engine/dispatcher.ts',
    reason: 'dispatcher: counts the outstanding commit jobs of every workspace for the commit caps',
    tables: ['engine_job'],
    statements: 1,
    why: 'claimCommits(): the running count per channel and per workspace that the caps are checked against while claiming. It reads channel and workspace ids only.',
  },
  {
    file: 'engine/dispatcher.ts',
    reason: 'dispatcher: finds the channel credentials of every workspace that are due for a refresh',
    tables: ['credential', 'channel'],
    statements: 1,
    why: 'claimRefreshes(): credentials of the whole install whose refresh_after has passed (ids only, no secret column); the join carries workspace_id. Each credential is then leased by (workspace_id, id) and its job carries the workspace id.',
  },
  {
    file: 'engine/dispatcher.ts',
    reason: 'health: counts the deliveries of every workspace that are due and unclaimed',
    tables: ['delivery'],
    statements: 1,
    why: 'unclaimedDueCount(): GET /api/healthz is public and has no workspace; it returns one number for the whole install (engine.md §13.6) and no row.',
  },
  {
    file: 'engine/sweeper.ts',
    reason: 'sweeper: finds attempts left dispatching by a dead worker, in every workspace',
    tables: ['attempt', 'part'],
    statements: 1,
    why: 'sweep() step 1: crash repair for the whole install (engine.md §13.5). The scan returns ids and workspace ids only, and the join carries workspace_id; each attempt is then changed by (workspace_id, id).',
  },
  {
    file: 'engine/sweeper.ts',
    reason: 'sweeper: finds prepare and commit jobs whose worker died, in every workspace',
    tables: ['engine_job'],
    statements: 1,
    why: 'sweep() step 2: stale engine_job rows of the whole install. Each row is then re-checked and put back in the queue (or deleted) in its own transaction with its own workspace id.',
  },
  {
    file: 'engine/sweeper.ts',
    reason: 'sweeper: finds preparing deliveries that have no job, in every workspace',
    tables: ['delivery', 'engine_job'],
    statements: 1,
    why: 'sweep() step 3a: a safety net over the whole install. The job lookup is tied to the delivery’s own workspace; each delivery is then locked by (workspace_id, id) before a job is queued.',
  },
  {
    file: 'engine/sweeper.ts',
    reason: 'sweeper: finds publishing deliveries that nothing will move, in every workspace',
    tables: ['delivery', 'engine_job', 'engine_timer', 'part', 'attempt'],
    statements: 1,
    why: 'sweep() step 3b: a safety net over the whole install. Every subquery is tied to the delivery’s own workspace; each delivery found gets retry_at by (workspace_id, id) and nothing else.',
  },
  {
    file: 'engine/sweeper.ts',
    reason: 'sweeper: finds unknown attempts that have no reconcile timer, in every workspace',
    tables: ['attempt', 'part', 'delivery', 'engine_timer'],
    statements: 1,
    why: 'sweep() step 3c: a safety net over the whole install. Every join carries workspace_id; the reconcile timer is then written under a lock on the delivery, with the delivery’s own workspace id.',
  },
  {
    file: 'media/index.ts',
    reason: 'media: is a stored file still referenced by an asset of any workspace',
    tables: ['asset'],
    statements: 1,
    why: 'storageKeyReferenced(): identical uploads in two workspaces share one content-addressed file, so before the file is unlinked the delete asks whether any asset row of any workspace still points at it. Only "yes or no" leaves the function.',
  },
  {
    file: 'media/index.ts',
    reason: 'media: is a stored file still referenced by a rendition of any workspace',
    tables: ['rendition'],
    statements: 1,
    why: 'storageKeyReferenced(): the second half of the same question, for rendition rows.',
  },
  {
    file: 'media/index.ts',
    reason: 'media worker start: lists the renditions of every workspace that say processing',
    tables: ['rendition'],
    statements: 1,
    why: 'startWorkers(): the media worker serves the whole install. A claimed cc.media job lives only in its worker’s memory, so a rendition left in `processing` by a crash is put back to `pending`: each listed row whose conversion lock is free, in its own statement with its own workspace id.',
  },
  {
    file: 'media/index.ts',
    reason: 'media worker start: lists the pending renditions of every workspace to queue their jobs',
    tables: ['rendition'],
    statements: 1,
    why: 'startWorkers(): every pending rendition gets its cc.media job again (deduplicated by key). Each job carries its workspace id and the handler filters by it.',
  },
];
