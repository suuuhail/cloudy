# Engine files to review line by line

Every file under `src/engine`, plus `src/events/**` and `src/main.ts`, that differs from the copy
taken before the port (`C:\Users\user\AppData\Local\Temp\claude\4d2ad4f06aca1bed\90c9ee27-abf0-4fc1-a3cb-065642398751\scratchpad\pre-port\src`).
All paths are under `C:\Users\user\Downloads\cloudclipp\cloudyy\app\apps\server\src\`.

"Repair" marks what the review repair (13 Nov, after the three reviewers) added on top of the port.
Files marked with a star change when or whether something is sent, claimed or re-run: read those first.

Unchanged since before the port (nothing to review): `engine/checks.ts`, `engine/connector-extras.ts`,
`engine/ctx.ts`, `engine/hooks.ts`, `media/listener.ts`.

## Read first

**`engine/commit.ts`** (star)
Port: a lost race when opening an attempt is errno 1062, 1213 or 1644 (nothing written, do not send; never retried); the database-only transactions around the send are re-run after a deadlock or lock wait; every statement names the workspace; `platform_code` is cut to 255 characters.
Repair: `insertAttempt` re-reads the part's `prepared_ref` under the delivery lock and sends that one (and opens no attempt if it is gone), so the reference reconcile reads later is the one that was sent; a `superseded` prepare result makes the commit loop re-read the delivery.

**`engine/prepare-part.ts`** (star)
Port: none (the port did not touch this file).
Repair: the prepare result is stored in a short transaction under the delivery lock, and only if the delivery is still in the state the job found and the part has no open attempt (`dispatching` / `unknown`); otherwise it is dropped and reported as `superseded`. Before, a late prepare could replace the container that had been sent, and reconcile then read "absent" from the wrong container (second post).

**`engine/sweeper.ts`** (star)
Port: datetime arithmetic rewritten for MariaDB (`timestampadd` / `timestampdiff`), the five whole-install scans wrapped in `acrossWorkspaces`, every follow-up statement names the workspace, delivery row locked before the timer is written.
Repair: the startup sweep no longer takes back the job of a worker that is alive (its liveness lock is held and the row is not stale); it re-reads the row under a lock before putting it back. Dead workers' jobs and unclaimed jobs are put back at once, as before.

**`engine/liveness.ts`** (new, star)
Repair: a named lock per engine worker (`worker.<id>`) and per rendition being converted (`rendition.<id>`), held on a connection of its own; `workerIsAlive` / `lockIsHeld` ask the server whether it is held. A lock dies with its connection, so "free" proves the holder is gone. It only decides who may take a job back early, never whether something is sent.

**`engine/engine.ts`** (star)
Port: pg-boss workers and the LISTEN connection replaced by one `QueueWorker` and a once-a-second read of wake-up rows; `drain()` claims with `claimJobs`; new `runUntil(deadline)` for a cron program; a job without a workspace id is not run.
Repair: the engine takes its liveness lock before its first sweep, re-takes it on the sweep timer if the connection was lost, and gives it back when it stops (after the last handler ends). `runUntil` now begins with the startup sweep by default (it was an ordinary sweep), so a job claimed by a run that was killed is put back at the next run instead of after 2 h / 6 h. New `workerId` getter.

**`engine/queues.ts`** (star; rewritten)
Port: the pg-boss wrapper is replaced by the table queue: `enqueueTask`, `claimTasks` (select for update skip locked + delete), `claimDeliveryJobs` (sets `claimed_at` / `claimed_by` on `engine_job`), `dueQueues`, and the `QueueWorker` loop (`start` / `stop` / `runUntil`). Retries are off; there is no retry column.
Repair: the delivery claim reads through the new index `(phase, claimed_at, run_at)` so it locks rows of its own phase only; `runUntil` no longer stops as "idle" when a job was due and the claim came back empty (it looks again after 50 ms, until the deadline).

**`engine/jobs.ts`** (star)
Port: a prepare/commit job is its `engine_job` row (no send); `resendDeliveryJob` clears the claim and restarts the lease with the same token; `finishDeliveryJob` takes the workspace; `tableJobSink` replaces the pg-boss sink for timer and refresh jobs.
Repair: none.

**`engine/dispatcher.ts`** (star)
Port: SQL converted (lateness test with `timestampadd`, no casts), each claim in a deadlock-retried transaction, the eight whole-install scans wrapped in `acrossWorkspaces`, `not exists (engine_job)` also matches the workspace, credential refresh leases taken one by one (no `FOR UPDATE OF`), new `unclaimedDueCount` for `/healthz`.
Repair: none.

**`engine/reconcile.ts`** (star)
Port: `ReconcileJob` carries the workspace; `platformIdClaimed` selects rows instead of `exists() = true` (which is 1 on MariaDB); write transactions are deadlock-retried and run after the platform reads; every statement names the workspace.
Repair: none. (It still reads `part.prepared_ref`; the repair in commit.ts and prepare-part.ts is what makes that the reference that was sent.)

**`engine/credentials.ts`** (star)
Port: single-flight token refresh uses a named lock on its own connection instead of an advisory transaction lock; the platform call runs with no transaction open; the save is one short compare-and-set transaction; failure bookkeeping is its own transaction.
Repair: none.

**`engine/transition.ts`** (star)
Port: the state change keeps its compare-and-set on matched rows and names the workspace; `lockDelivery` and `anyPartLive` take the workspace; `anyPartLive` selects a row instead of `exists()`.
Repair: none.

**`engine/rate.ts`** (star)
Port: `ON CONFLICT DO NOTHING` became a no-op `onDuplicateKeyUpdate` on `rate_bucket` (no workspace on that table); buckets are locked before the insert; the refill rate uses the exact quotient when the stored DECIMAL was rounded, so a token is not due 1 ms late.
Repair: none.

**`engine/timers.ts`** (star)
Port: `setTimer` uses `upsertInWorkspace` on `(delivery_id, kind)`; `clearTimer` / `getTimer` take the workspace; a JSON payload arriving as text is refused.
Repair: none.

## Then

**`engine/prepare.ts`**
Port: `PrepareJob` carries the workspace; statements name it; in the "open native attempt" branch the delivery row is locked before the reconcile timer is written (the old order deadlocks on InnoDB).
Repair: a `superseded` result from `prepareOnePart` ends the job without a state change (someone else moved the delivery on).

**`engine/verify.ts`**
Port: `VerifyJob` carries the workspace; every statement names it; the two write transactions are deadlock-retried and run after the platform reads.
Repair: none.

**`engine/precheck.ts`**
Port: `PrecheckJob` carries the workspace; the timer read and `clearTimer` calls name it.
Repair: none.

**`engine/progress.ts`**
Port: `wake()` inserts a wake-up row instead of `pg_notify`; `budgetSince`, `partStates`, `rootPart` take the workspace; the history is ordered by `delivery_state_change.seq`; 0/1 from MariaDB is turned into a boolean.
Repair: none.

**`engine/actions.ts`**
Port: workspace filter added to 16 statements; calls follow the new `clearTimer` / `loadBundle` / `rootPart` signatures.
Repair: none.

**`engine/pieces.ts`**
Port: workspace filter added to 12 statements; a document nested deeper than 31 levels is refused with 422 before anything is written (MariaDB's JSON limit).
Repair: none.

**`engine/load.ts`**
Port: `loadBundle(core, workspaceId, deliveryId)` filters the delivery read by workspace; media byte counts go through `Number()` (BIGINT).
Repair: none.

**`engine/refresh.ts`**
Port: the "expiring" warning transaction is deadlock-retried. Nothing else.
Repair: none.

**`engine/wake.ts`**
Port: the NOTIFY channel is replaced by `engine_wake` rows: `requestWake` inserts one (visible at commit), `consumeWakes` deletes what is there with skip locked.
Repair: none.

**`engine/db.ts`**
Port: new `engineTx(db, fn)`: a transaction that is run again after errno 1213 / 1205, for database-only closures that re-read what they decide on; it refuses a transaction handle.
Repair: none.

**`engine/core.ts`**
Port: `boss` removed from `EngineDeps`; the comment states that every query filters by workspace itself (no row-level security).
Repair: none. (The "platform down" streak still lives in this file's in-memory counters: see the open question in repair.md.)

**`engine/config.ts`**
Port: the two job timeouts are still read from `QUEUE_DEFINITIONS` (3600 s, 10800 s); two dead fallbacks and three comments removed.
Repair: none.

**`engine/service.ts`**
Port: no `boss`; API-side code gets a job sink that sends nothing (it never sends jobs).
Repair: none.

**`engine/index.ts`**
Port: `wakeDispatcher` inserts a wake-up row; `WAKE_CHANNEL` is gone; exports `unclaimedDueCount` and the `runUntil` types.
Repair: none.

**`engine/views.ts`**
Port: comment only.
Repair: none.

**`events/index.ts`**
Port: `workspaceId` is required and checked; the unused `pg_notify` line is gone; the insert keeps `returning(id, seq)`.
Repair: none.

**`events/projector.ts`**
Port: the cursor row is locked `FOR UPDATE` first and created only if missing; the outbox read is a listed whole-install scan; `clock_timestamp()` became `dbNow()`.
Repair: none.

**`main.ts`**
Port: no `startQueues`, no `boss`; one pool on the runtime login; the boot check reads the migration ledger through that pool.
Repair: none. (It still starts the engine and the media worker in every web process; with the repair a second copy no longer takes over the first one's running jobs.)

## Also changed by the repair, outside the list above

- `src/db/migrations-mariadb/0005_claim_index_and_post_ids.sql` (new): index `engine_job_phase_claim_idx (phase, claimed_at, run_at)`; `part.platform_id` and `attempt.platform_id` widened from 255 to 768 characters.
- `src/media/index.ts`: a conversion holds the lock `rendition.<id>`; the worker start resets only `processing` renditions whose lock is free; a finished rendition never loses its file to a second finisher; a job claimed while the worker stops is put back in the queue.
- `src/db/types.ts`: one comment (index name).

## Open points the owner decided to keep as they are (2026-11-14)

The owner's decision: keep all five as they are for the first release; if the app fails in use, fix them one by one in new commits.

1. The "platform down" count of failures in a row stays in one process's memory. With a publisher that is a new process every minute, the alert after three failures will rarely fire. Publishing is not affected.
2. A re-run commit job that finds another worker in the middle of sending still deletes the shared job row, so the channel limit stops counting that send.
3. A post id longer than 768 characters cannot be recorded; the delivery ends in `needs_review`.
4. If the liveness lock cannot be opened, the engine logs a warning and runs without it.
5. A second token refresh job can start while one runs. The call to the platform is still guarded by the lock `credential.<id>` and the version check.
