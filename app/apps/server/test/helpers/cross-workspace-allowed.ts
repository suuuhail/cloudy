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
    file: 'submissions/store.ts',
    reason: 'submissions: finds the workspaces with Submit automatically on for a campaign',
    tables: ['campaign'],
    statements: 1,
    why: 'workspacesToTend() (ADR 0013) runs from the submit job, which serves every workspace, so it cannot name one. It reads only the workspace ids of campaigns with the switch on; everything after it runs per workspace, inside withWorkspaceOn(), and names that workspace in every statement (test/integration/clip-submissions.test.ts).',
  },
  {
    file: 'submissions/store.ts',
    reason: 'submissions: finds the workspaces with submissions that are not finished',
    tables: ['clip_submission'],
    statements: 1,
    why: 'workspacesToTend() (ADR 0013): the submit job looks after submissions still waiting, being tried or sent, in every workspace. It reads only their workspace ids; the work itself runs per workspace.',
  },
  {
    file: 'submissions/store.ts',
    reason: 'submissions: is a post being published in any workspace, so Chrome waits',
    tables: ['delivery', 'delivery_state_change'],
    statements: 1,
    why: 'postingBusy() (ADR 0013 §6, ADR 0021): Chrome shares the plan with the publisher, so it never starts while any post is being published, in any workspace. It reads the ids of the publishing deliveries and when each last went publishing (each state change joined to its own delivery: the composite foreign key delivery_state_change (workspace_id, delivery_id) makes a match across workspaces impossible) or ended its last recheck, leaving out those only waiting for their recheck and those on a Sandbox channel (ADR 0023). The attempts, parts and channels it reads for that are matched on the delivery workspace_id and id, so they are not exempt here and the check still reads them. Whether any exists; nothing is changed, and only the earliest time leaves the job, never a post or a workspace',
  },
  {
    file: 'submissions/store.ts',
    reason: 'submissions: is a request being sent (an attempt dispatching) in any workspace, so Chrome waits',
    tables: ['attempt'],
    statements: 1,
    why: 'postingBusy() (ADR 0013 §6): as above, for an attempt whose request is on its way (outcome dispatching: a send or an upload at commit time; an unknown attempt, whose request is over, is not counted, nor is one on a Sandbox channel, ADR 0023: its part, delivery and channel are matched on the attempt workspace_id). It reads one time, whether one exists; nothing is changed.',
  },
  {
    file: 'submissions/session.ts',
    reason: 'submissions: finds the Content Rewards sign-ins that end within three days, in every workspace',
    tables: ['marketplace_session'],
    statements: 1,
    why: 'remindSessionsEnding() (ADR 0013 §7) runs from the submit job for every workspace. It reads only the workspace and id of sessions about to end; each reminder is then written in a transaction that names that workspace in every statement. The sealed session itself is not read.',
  },
  {
    file: 'media/retention.ts',
    reason: 'media retention: finds the files marked to be freed in every workspace',
    tables: ['asset'],
    statements: 1,
    why: 'freeRequestedFiles() (ADR 0019 §2) runs from the cron publisher, which serves every workspace. It reads only the workspace and id of files that a campaign clean-up marked; each file is then checked and freed per workspace by the media service, which names that workspace in every statement (test/integration/campaign-clean-up.test.ts).',
  },
  {
    file: 'media/retention.ts',
    reason: 'media retention: lists the workspaces and how many days each keeps files',
    tables: ['workspace'],
    statements: 1,
    why: 'workspacesKeepingDays() (ADR 0019 §3): the daily file sweep serves every workspace. It reads only workspace ids and their media_keep_days; everything after it runs per workspace and names that workspace in every statement (test/integration/retention.test.ts).',
  },
  {
    file: 'maintenance/daily.ts',
    reason: 'housekeeping: lists every workspace to thin out its old post records',
    tables: ['workspace'],
    statements: 1,
    why: 'runMaintenance() (ADR 0019 §4): the daily housekeeping serves every workspace. It reads only the workspace ids; pruneOldRecords() then names one workspace in every statement (test/integration/retention.test.ts).',
  },
  {
    file: 'campaign-stock.ts',
    reason: 'next-batch reminder: finds the active campaigns with saved details in every workspace',
    tables: ['campaign'],
    statements: 1,
    why: 'remindNextBatch() (ADR 0012) runs from the cron publisher, which serves every workspace, so it cannot name one. It reads only the workspace and id of active campaigns; everything after it runs per workspace, inside withWorkspaceOn(), and names that workspace in every statement (test/integration/campaign-stock.test.ts).',
  },
  {
    file: 'auth/api-keys.ts',
    reason: 'api key: finds the key by the hash of the key a program presented',
    tables: ['api_key'],
    statements: 1,
    why: 'findApiKey() (ADR 0011): the key is how a program says which workspace it acts in, so the lookup cannot name one. It matches only the sha256 of the presented key, which is unique, and returns that one key’s own row; the key’s user must still be a member of that workspace (test/integration/api-keys.test.ts).',
  },
  {
    file: 'auth/workspace.ts',
    reason: 'sign-in: finds the workspace of the signed-in user by their user id',
    tables: ['member'],
    statements: 1,
    why: 'findMembership(): this lookup is how a request learns its workspace, so it cannot name one. It is keyed by the user id of the verified session and returns only that user’s own membership (test/integration/membership.test.ts).',
  },
  {
    file: 'auth/workspace.ts',
    reason: 'user bootstrap: looks for a workspace the user already belongs to, by their user id',
    tables: ['member'],
    statements: 1,
    why: 'ensureUserWorkspace(): before it creates a workspace for a new user (the owner or an invited user) it asks whether the user already has one. No workspace is known yet; the read is keyed by the user id and runs under a lock on that user’s own row.',
  },
  {
    file: 'auth/users.ts',
    reason: 'users page: finds the workspace of each user, by their user ids',
    tables: ['member'],
    statements: 1,
    why: 'listUsers() for the owner’s Users page (ADR 0009 §3, owner only): each user has one workspace of their own, and the page shows each user’s channel count and storage. This read maps user ids to workspace ids; every later statement names the workspaces it found.',
  },
  {
    file: 'auth/users.ts',
    reason: 'users page: finds the workspace of one user the owner acts on, by their user id',
    tables: ['member'],
    statements: 1,
    why: 'workspaceOfUser() for the owner’s Users page (ADR 0009 §3, owner only): setting a user’s storage cap and deleting a user act on that user’s own workspace, which is found by their user id. Every later statement names that workspace.',
  },
  {
    file: 'events/projector.ts',
    reason: 'projector: reads the new events of every workspace from the outbox, in seq order',
    tables: ['event'],
    statements: 1,
    why: 'projectPendingEvents(): one projector turns the events of the whole install into notifications, in outbox order. Every later statement of the run names the workspaces of the events it read, and a notification is written with its event’s own workspace id.',
  },
  {
    file: 'api/routes/app-credentials.ts',
    reason: 'platform apps: counts the live channels of every workspace that use the app the owner removes',
    tables: ['channel'],
    statements: 1,
    why: 'DELETE /api/app-credentials/:platform (owner only, ADR 0009 §2): the platform apps belong to the install and every workspace’s channels connect through them, so the app may only go when no live channel of any workspace uses it. The count is keyed by the app id and returns a number only.',
  },
  {
    file: 'api/routes/app-credentials.ts',
    reason: 'platform apps: unlinks the removed channels of every workspace from the app the owner removes',
    tables: ['channel'],
    statements: 1,
    why: 'DELETE /api/app-credentials/:platform (owner only): removed channels keep their row for the ledger but must let go of the app before it is deleted (channel_platform_app_fk is RESTRICT). It sets one column to NULL on rows that point at this app id, and only after the count above found no live channel.',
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
