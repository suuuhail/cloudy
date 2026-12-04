# Engine specification: scheduling and publishing

*Status: draft v1, 2026-11-11. Owner: founder. This document is the source of truth for how CloudClipp schedules and publishes. Code must follow it; if code and spec disagree, the spec wins until an ADR changes it. Clean-room note: this spec is written from first principles and official platform documentation. It contains no code, schema or identifiers taken from any other scheduler.*

---

## 1. Purpose and guarantees

The engine turns "post this content to these channels at this time" into platform API calls, and guarantees:

- **G1 – At most once.** A piece of content is never published twice to the same channel for the same occurrence, including through crashes, restarts, timeouts and retries.
- **G2 – On time.** A post goes out within a small, measured window after its due time, or the user is told why not.
- **G3 – Never silent.** Every delivery ends in a state with a typed, human-readable reason. Nothing waits unnoticed.
- **G4 – No surprise backlog.** After an outage, nothing older than its allowed lateness is published without a person deciding to.
- **G5 – Secrets stay secret.** Tokens and passwords never appear in job payloads, ledger rows, events, logs or API responses.

"Exactly once" in marketing copy means G1 plus reconciliation that turns almost every uncertain case into a definite one. Where a platform gives no way to check, the engine says so (`needs_review`) instead of guessing.

## 2. Vocabulary

| Term | Meaning |
|---|---|
| **Piece** | Content written once: a base document, plus optional per-channel variants. |
| **Channel** | One connected destination account (a profile, page, server channel, blog and so on). |
| **Connector** | The code module for one platform. It declares a manifest (capabilities, limits, idempotency strategy, rate rules) and implements a few operations. |
| **Delivery** | The schedulable unit: one piece × one channel × one occurrence. It has a due time and a state. |
| **Part** | An ordered item inside a delivery: the root post, each thread reply, and the first comment. Each part is published separately and has its own platform id. |
| **Attempt** | One irreversible platform call for one part, recorded in an append-only ledger. |
| **Prepare** | Repeatable work done before the due time: uploading media, creating media containers, rendering files. |
| **Commit** | The single irreversible call that makes a part public. |
| **Reconcile** | Finding out whether an uncertain commit actually created the post. |
| **Lateness** | How long after the due time the engine may still publish without asking. Default: 60 minutes. |

## 3. Delivery states

| State | Meaning | Kind |
|---|---|---|
| `draft` | Being written; not scheduled. | editable |
| `awaiting_approval` | Submitted to an internal or client approver. | editable (edits reset approval) |
| `changes_requested` | Approver asked for changes. | editable |
| `scheduled` | Approved (or approval not required), waiting for its prepare time. | editable |
| `preparing` | Prepare step running. | locked briefly |
| `ready` | Prepared; waiting for the due time. | editable (edit → back to `scheduled`) |
| `blocked` | A pre-due check failed (token, quota, media, URL reachability). Checks repeat until fixed or lateness runs out. | editable |
| `publishing` | Committing parts. | **locked** |
| `retry_wait` | Waiting for a retry time after a definite, retryable failure or a rate limit. | editable unless a part is already live |
| `paused` | The channel needs reconnecting. Resumes after reconnect if still within lateness. | editable |
| `needs_review` | An outcome cannot be determined automatically; a person must decide. | resting |
| `partially_published` | Some parts are live and a later part failed permanently. The user can resume or stop. | resting |
| `published` | Every part is live. | terminal |
| `failed` | Failed permanently before anything went live. | terminal |
| `missed` | Lateness ran out before commit. | terminal (user may "publish now", which creates a new attempt cycle) |
| `cancelled` | User cancelled before commit. | terminal |

## 4. Allowed transitions

One table in code defines these; one guard function enforces them; property tests cover them (§14). Any transition not listed is a bug.

| From | To | Trigger |
|---|---|---|
| `draft` | `awaiting_approval` | submitted, approval required |
| `draft` | `scheduled` | scheduled, no approval required |
| `awaiting_approval` | `scheduled` / `changes_requested` | approver decision on the **current content version** |
| `changes_requested` | `awaiting_approval` | resubmitted |
| `scheduled` / `ready` / `blocked` / `awaiting_approval` | `draft` | user unschedules |
| `scheduled` | `preparing` | dispatcher claims at prepare time |
| `preparing` | `ready` | prepare succeeded |
| `preparing` | `scheduled` | transient prepare failure (retry before due time) |
| `preparing` / `ready` | `blocked` | pre-due check or prepare failed with a fixable problem |
| `blocked` | `scheduled` | problem fixed (re-check passes) |
| `ready` | `publishing` | dispatcher claims at due time |
| `ready` / `scheduled` | `scheduled` | content edited (needs re-prepare) |
| `publishing` | `published` | last part accepted or found |
| `publishing` | `retry_wait` | definite retryable failure or rate limit |
| `publishing` | `paused` | auth failure that refresh cannot fix |
| `publishing` | `needs_review` | reconcile is impossible or inconclusive |
| `publishing` | `partially_published` | part k > 1 failed permanently |
| `publishing` | `failed` | part 1 failed permanently |
| `retry_wait` | `publishing` | retry time reached and still within lateness |
| `paused` | `ready` / `scheduled` | channel reconnected within lateness (`scheduled` if prepared refs expired) |
| `scheduled` / `ready` / `blocked` / `retry_wait` / `paused` | `missed` | lateness exceeded and **no part is live** |
| `retry_wait` / `paused` | `partially_published` | lateness exceeded and an earlier part **is** live |
| `needs_review` | `published` / `publishing` / `cancelled` | user confirms live / says not posted (publish now) / cancels |
| `partially_published` | `publishing` / `published` | user resumes / user marks remaining parts skipped |
| `missed` | `publishing` | user chooses "publish now" |
| any non-terminal state with no live part, except `publishing` | `cancelled` | user cancels |

"User unschedules" and "user cancels" need no live part (§13.1). A post the platform holds for its time (native scheduling, §5) has a live part: for it, unschedule and cancel first **take the post back** from the platform (§13.3), which replaces the live part; only then does `ready` move to `draft` or `cancelled` through the rows above. (Added 2026-11-26, ADR 0014.)

## 5. Timing

- **Instants are stored in UTC.** Local time and IANA time zone apply only to how schedules are entered and displayed, and to recurrence rules (§13.4).
- **`due_at`**: when the post should go live.
- **`prepare_at` = `due_at` − prepare lead.** The lead comes from the connector manifest and the media involved. Defaults are in §16. A lead must be shorter than any expiry of prepared platform objects (for example, media containers that expire after 24 h).
- **`max_lateness`**: default 60 minutes, configurable per workspace and per delivery. After `due_at + max_lateness`, no commit starts automatically.
- **Pre-due checks** (token health, quota forecast, prepared media present, public media URL reachable):
  - at **T−24 h** and **T−1 h**: warn only (alert plus channel health);
  - at **T−30 min**: a gate. If it fails, the delivery becomes `blocked` and the owner is alerted while there is still time to fix it. Token validity must reach at least 24 h beyond due, so retries can't run into an expiry.
- **Native platform scheduling.** If a connector supports it and the channel allows it (for example, upload ahead with a platform publish time, or a page post scheduled 10 min to 30 days ahead), the commit happens during prepare with the platform's schedule parameter. The delivery records `platform_scheduled = true` and stays `ready`. At `due_at` plus the verification delay, a verify read confirms the post is live. If it isn't, the delivery moves to `needs_review`. This keeps posts on time even if our server is down at the due time. Until shortly before the due time, the person can still unschedule or cancel such a post: the engine takes it back from the platform first (§13.3).

## 6. Dispatch and fairness

- A single **dispatcher** loop runs every 5 s, and wakes early on a database notification (for example, "publish now").
- Each tick claims due work with `SELECT … FOR UPDATE SKIP LOCKED LIMIT n`:
  - `scheduled` with `prepare_at ≤ now` → enqueue a prepare job;
  - `ready` with `due_at ≤ now` → enqueue a commit job;
  - `retry_wait` with `retry_at ≤ now` → enqueue the pending job;
  - `blocked` → re-run checks on a backoff.

  The state change and the job insert happen **in the same transaction**. The job's singleton key is `delivery:{id}:{phase}`.
- **The job queue has retries switched off.** The engine owns all retry decisions. The job's timeout is longer than the longest operation deadline it runs.
- **Concurrency:**
  - at most 1 running commit per channel (job group = channel);
  - at most N running commits per workspace (default 4);
  - a global worker pool sized for the host.
- **Fairness:** when more work is due than can run, claim in round-robin order across workspaces (rank each workspace's due deliveries by `due_at`, then take rank 1 from every workspace before rank 2, and so on). Optional jitter of up to 15 s applies only to channels whose platform has shared per-IP or per-app limits, and never to "publish now".
- The dispatcher records its last tick time. Health and the dead-man ping depend on it (§13.6).

## 7. Prepare

- Prepare must be **safe to repeat**. It stores what it created per part in `prepared_ref` (uploaded media ids, container ids, upload-session addresses), together with any expiry the platform states.
- Before uploading, prepare checks `prepared_ref`. If a valid reference exists, it reuses it (resuming an upload session where the platform supports that).
- Outcomes:
  - success → `ready`;
  - transient failure → back to `scheduled` with a backoff (prepare failures before the due time never count against lateness);
  - media or validation rejection → `blocked`, with the rule that failed. This also flags a gap in the pre-flight rules: pre-flight should have caught it at compose time;
  - auth failure → refresh once, then `paused`.
- **Prepared refs can expire.** If they have expired when commit starts, the delivery goes back to `scheduled`, re-prepares, and commits as soon as it is ready (still within lateness).

## 8. Commit protocol (per part)

Parts are committed in `seq` order. For each part:

1. **Check:** the delivery is `publishing`, and this part has no successful attempt (I4). The previous part has been accepted, and its `delay_after_prev` has passed (if not, set `retry_at` and stop; this is not a failure).
2. **Rate tokens:** take tokens from every applicable bucket (channel, app, egress IP, daily windows) **all or nothing**, in one transaction. If refused → `retry_wait` with `retry_at` = earliest refill. No worker is held while waiting.
3. **Fresh credential:** the access token must remain valid for at least the operation deadline plus 5 minutes. If it won't, refresh it single-flight (§11.4).
4. **Record the attempt:**
   - insert `attempt(part, attempt_no, idem_key, outcome = dispatching, dispatched_at = now, deadline_at = now + deadline)`;
   - **COMMIT this transaction before sending anything.**
   - If the insert violates "one open attempt per part" (I2), another worker owns this part: stop without sending.
5. **Send** the irreversible request with a hard deadline (an abort signal), carrying the idempotency key if the platform supports one.
6. **Classify** the result (§9). In one transaction, update the attempt (outcome, platform id, permalink, error kind, platform code, redacted response excerpt) and the part and delivery states.
7. **Continue:** if accepted, move to the next part (honouring its delay). If it was the last part, the delivery becomes `published`.

**Idempotency key:** `cc:{part_id}`. It stays the same for every attempt on the part and never changes with edits; edits are locked while a part is in flight (I7).

### Ledger invariants

These are enforced by the database where possible, otherwise by the guard plus tests.

- **I1** An attempt row with outcome `dispatching` is committed before the first byte of its request is sent.
- **I2** At most one *open* attempt per part (outcome `dispatching` or `unknown`). Enforced by a partial unique index.
- **I3** At most one *successful* attempt per part (`accepted` or `reconciled_found`). Enforced by a partial unique index.
- **I4** A part with a successful attempt is never committed again.
- **I5** While a part's latest attempt is `unknown`, nothing is sent for that part. Only reconcile (§10) or a person (via `needs_review`) can close it.
- **I6** `accepted` requires a platform post id. A permalink is also required, unless the connector manifest declares that the platform has none.
- **I7** A delivery's content, target and due time cannot change while any of its parts is being committed or has an `unknown` attempt. Such edits are rejected with "publishing in progress".
- **I8** While the dispatcher is healthy, no delivery stays in `scheduled`/`ready` more than 60 s past its prepare or due time without being claimed.
- **I9** No secret appears in job payloads, attempt rows, events or logs. Jobs carry ids only, and credentials are decrypted inside the worker at call time.
- **I10** A later part's failure never changes the recorded success of an earlier part.
- **I11** After any outage, a delivery whose `due_at + max_lateness` has passed is never published without a person choosing to.

## 9. Outcomes and error kinds

**Attempt outcomes** (closed set):

| Outcome | Meaning | Next step |
|---|---|---|
| `dispatching` | Recorded; request in flight | (sweeper turns stale ones into `unknown`, §13.5) |
| `not_sent` | Failed before the request could reach the platform (DNS failure, connection refused, failed before writing) | Safe to retry |
| `rejected` | Platform definitively refused (a parsable 4xx error, including 429) | Act on the error kind |
| `accepted` | Platform confirmed creation, with an id | Part is live |
| `unknown` | Request may have been processed: timeout or reset after sending, 5xx, 2xx with no usable id, unparsable response | Reconcile |
| `reconciled_found` | Reconcile found the post | Part is live (store id and URL) |
| `reconciled_absent` | Reconcile proved the post does not exist | A new attempt is allowed |

**Error kinds** (closed set, carried with `rejected` and `not_sent`):

| Kind | Engine action |
|---|---|
| `auth_expired` | Refresh once, then a new attempt. If refresh fails → `paused`, channel `needs_reconnect`. |
| `auth_revoked` / `permission_missing` | `paused`; channel `needs_reconnect` with the reason. |
| `rate_limited(retry_at)` | `retry_wait` until `retry_at` (from Retry-After or reset headers; otherwise backoff); set `blocked_until` on the bucket. |
| `quota_exhausted(reset_at)` | `retry_wait` until reset if within lateness, otherwise `missed`/`partially_published`. Always alert. |
| `validation(field)` | Permanent: `failed`, or `partially_published` if an earlier part is live. Show the message. |
| `media_rejected(rule)` | Permanent, as above. Also log a pre-flight rules gap. |
| `policy_blocked` | Permanent (duplicate content, spam or policy refusal). Show the platform's reason. |
| `transient` | Retry with backoff (§11.1). |
| `platform_down` | Retry with backoff. Alert after 3 consecutive failures for the platform. |
| `outcome_unknown` | Used only with outcome `unknown`; triggers reconcile. |

**Mapping order inside a connector:**

1. Transport facts (never connected → `not_sent`; timeout or reset after sending → `unknown`).
2. HTTP status.
3. The platform's structured error code (JSON field).
4. Only as a last resort, a documented message pattern; a lint rule flags substring matching outside a connector's error table.

An unmapped 4xx becomes a permanent `validation` error that shows the raw platform code. An unmapped failure after sending becomes `unknown`.

## 10. Reconcile

Each connector declares exactly one strategy in its manifest. Reconcile starts as soon as an attempt becomes `unknown`.

| Strategy | Procedure | Decides |
|---|---|---|
| `native_key` | Resend the same request with the same idempotency key. The platform returns the original result if it already processed the request. The key must still be inside the platform's retention window; outside it, fall back to the connector's secondary strategy or `needs_review`. | found or (re-)accepted |
| `record_key` | We chose the record identifier before sending. Read it back. | found or absent (one authoritative read) |
| `container` | Read the status of the media container or upload session created during prepare. "Published" means found. "Not published" while the container is still valid means absent: the platform publishes a container at most once, so committing again is safe. | found or absent |
| `lookup` | Search the account's recent posts created after `dispatched_at − 2 min`. Match on a fingerprint: normalised text hash plus media count, and the parent id for replies. Requires **two absent reads, at +60 s and +5 min** after dispatch, before concluding absent. | found, or absent after two reads |
| `none` | The platform offers no way to check. | always `needs_review` |

- `reconciled_absent` closes the attempt. The next attempt (`attempt_no + 1`) is then allowed and counts against the retry budget.
- **`needs_review`** shows the evidence: request time, error, and what the lookup saw. The user can choose:
  - "It's live", with an optional link → `reconciled_found`;
  - "It's not there, publish now" → `reconciled_absent` plus a new attempt;
  - "Cancel".
- **Found after absent.** If a later read finds a post after reconcile concluded absent, raise a `possible_duplicate` alert and count the `found_after_absent` metric. A non-zero value means a connector's lookup is too weak and should be downgraded to `none`.

## 11. Retries, rate limits, credentials and pausing

### 11.1 Retry budgets
- `transient` / `platform_down` / `not_sent`: up to 5 attempts per part, with backoff 30 s, 2 min, 5 min, 10 min, 20 min (±20% jitter), and never past lateness.
- `rate_limited`: waits don't count against the budget, but they are still bounded by lateness.
- The HTTP client never retries POST, PUT, PATCH or DELETE. It may retry GET and HEAD (idempotent reads) twice with a short backoff.

### 11.2 Rate buckets
- Scope keys: `chan:{channel}:{operation}`, `app:{app_credential}:{operation}`, `ip:{egress}:{platform}`, plus **daily windows** (for example, a rolling 24 h publish cap per account, or uploads per project per day with the platform's reset time).
- Buckets come from the connector manifest. When the platform publishes a different limit, the live value from the platform overrides it (for example, a "remaining publishes" endpoint).
- Response headers (`Retry-After`, rate-limit remaining and reset headers) update `blocked_until` and the remaining tokens.
- The composer's quota forecast reads the same buckets plus scheduled deliveries.

### 11.3 Pausing
- When a channel's credential is revoked or the platform refuses to refresh it, its health becomes `needs_reconnect`. When their time comes, its deliveries move to `paused` instead of `publishing`. A refresh the platform never answered does not do this (§11.4).
- After a reconnect, paused deliveries still within lateness go back to `ready` (or to `scheduled` if prepared refs expired). The rest become `missed` (or `partially_published`), and one digest alert is sent.

### 11.4 Credential refresh
- Refresh is **single-flight per credential**: take an advisory lock, re-read the credential's version, and refresh only if it is still the version that needed refreshing (compare-and-set).
- A rotated refresh token is saved **before** the new access token is used.
- A proactive refresh job runs well inside each platform's token lifetime (from the manifest's token policy). One transient refresh failure never disconnects a channel. Only a definite `invalid_grant`-style answer, or repeated failures past the token's expiry **that the platform answered**, does.
- **A refresh the platform never answered never disconnects a channel** (ADR 0020). "Never answered" means no response came back at all: no connection, DNS, the outbound proxy down or refusing, a deadline with nothing back. Such a failure says nothing about the sign-in, and reconnecting could not help, since the sign-in needs the same network.
  - It is not counted toward "repeated failures", and the refresh is tried again after the usual retry delay.
  - Once the access token has run out, the channel's health becomes `degraded` with the reason (for example "Could not reach Google (EPROXY_UNREACHABLE); retrying."), and `channel.unhealthy` is emitted once.
  - The next refresh that works makes the channel `healthy` again and emits `channel.recovered`. No reconnect is needed.
  - Deliveries are not paused for `degraded`. Their own calls fail as transient and follow the usual retries, blocks and lateness.

## 12. Parts, threads and verification

- Part *n+1* needs part *n*'s platform id (a reply must reference its parent). Part *n+1* is committed only after part *n* is `accepted` or `reconciled_found`, and after `delay_after_prev` measured from part *n*'s acceptance.
- **Partial publishing:**
  - if part k > 1 fails permanently, the delivery becomes `partially_published` and parts 1…k−1 stay live and recorded;
  - "Resume" retries from part k with a new attempt cycle;
  - "Skip remaining" marks the delivery `published` with a note.
- **Verification after publishing.** For connectors whose manifest declares read-back, verify jobs run at **+2 min and +24 h** after acceptance, reading the post by platform id:
  - post missing or not visible → set `verification = vanished`, emit `delivery.vanished` and alert (the state stays `published`, since we did publish it);
  - success → `verification = verified`;
  - connectors without read-back → `verification = unverifiable`, shown as such in the UI.

## 13. Edits, cancellation, recurrence, outages

### 13.1 Edits
- **Allowed** in `draft`, `awaiting_approval`, `changes_requested`, `scheduled`, `ready`, `blocked`, `retry_wait` and `paused`, as long as no part is live.
- **Effect of an edit:**
  - it bumps `content_version`;
  - a `ready` delivery goes back to `scheduled` (re-prepare);
  - if the approval policy requires approval, the delivery goes back to `awaiting_approval`, because an earlier approval was bound to the old version.
- **After a partial publish,** edits apply only to parts that are not yet live.
- **While in flight** (I7), edits are rejected.

### 13.2 Cancellation
- Allowed until the first part's commit starts.
- During `publishing`, "cancel" means "stop after the current part". The result is `partially_published`, or `cancelled` if nothing went live.

### 13.3 Deleting a published post, and taking back a post the platform holds
Deleting a **published** post from the platform is a separate, explicit connector operation with its own attempt record. It is out of scope for v1 of the engine.

**Taking back a post the platform holds for its time** (added 2026-11-26, ADR 0014). It applies to a delivery in `ready` with `platform_scheduled = true` whose only part is live through the native commit (§5), on a connector that has the `takeBack` operation (connectors.md §3; YouTube only).

1. **The request.** "Unschedule" or "cancel" on such a delivery records a take-back request: a `take_back` timer due now, whose payload says where the delivery goes afterwards (`draft` or `cancelled`), and a wake-up. The action itself calls no platform. The delivery stays `ready` and its reason says the post is being taken back. A second request while one is waiting changes nothing. The request is refused (409) when the due time is less than **5 minutes** away, when a commit is in flight, or when the delivery is not in the state above.
2. **The job** (from the timer, like verify; no rate tokens are taken):
   1. Re-check under the delivery lock: still `ready`, `platform_scheduled`, exactly one live part with a platform id, and the due time at least **2 minutes** away. If not, the request is dropped, the timer cleared, and the reason says why (the post stays scheduled and publishes at its time).
   2. Insert a `take_back` row (delivery, part, platform id, where to go afterwards, `outcome = dispatching`, deadline) and **commit it before any request leaves**. At most one open take-back per part (the same unique-key device as I2). An open row left by a dead worker is marked `unknown` before the next try: taking back starts with a read, so a second try is safe.
   3. Call `takeBack(platformId)`. The connector reads the post first and **deletes it only while it is still not public** (YouTube: `privacyStatus = private`). A post that is already public is never deleted (`already_public`). A post the platform no longer has counts as taken back. After a timeout or a server error on the delete, it reads again: gone means taken back, still there means not taken back, no answer means unknown.
3. **The result**, in one transaction with the take-back row's outcome (`taken_back`, `not_taken_back` or `unknown`):
   - **taken back:** the live part becomes `replaced` and a fresh pending part with the same kind and media takes its place (as for "not posted, publish now", §10), `platform_scheduled = false`, `prepared_ref` cleared, the verify and pre-due timers cleared, and the delivery moves `ready → draft` (trigger `unschedule`) or `ready → cancelled` (trigger `cancel`) with no live part. Event `delivery.taken_back`. Scheduling it again uploads it again.
   - **not taken back** (a definite refusal, an auth or permission error, quota, or already public): the delivery stays `ready` and natively scheduled, its verify timer stays, and its reason and the event `delivery.take_back_failed` tell the person that it **will still publish at the due time**, and why. The engine does not try again by itself.
   - **unknown:** as "not taken back", but the message says Cloudy could not confirm. The native verify read at due + delay settles it: a post that is gone moves the delivery to `needs_review` (§5).

### 13.4 Recurrence
- A series stores an RRULE plus an IANA time zone, and materialises one delivery per occurrence up to a horizon (default 60 days ahead, topped up daily).
- Occurrence times are computed in local time, so DST is handled: "every weekday at 09:00 Europe/London" stays at 09:00 local.
- Each occurrence is an independent delivery with its own state, platform id and metrics. **One failed occurrence never stops the series.**
- **Editing a series:**
  - "this occurrence" edits that one delivery;
  - "this and future" regenerates the future occurrences that haven't started, and leaves published and in-flight ones untouched.

### 13.5 Sweeper
Runs every 30 s:
- turns `dispatching` attempts older than **2 × their deadline** into `unknown`, and schedules reconcile (the crash case);
- re-enqueues deliveries in `preparing` or `publishing` whose job has disappeared and which haven't changed for 2 × the longest job timeout. This is safe because of I2 to I5.

### 13.6 Outage recovery and health
- On startup, the sweeper runs before the dispatcher.
- The dispatcher then processes due work in `due_at` order. Anything whose `due_at + max_lateness` has passed becomes `missed` (or `partially_published`) and goes into a single digest alert. **It is never published automatically** (I11).
- **`/healthz` fails** if:
  - the dispatcher hasn't ticked for 30 s;
  - any delivery has been due and unclaimed for more than 60 s;
  - the database is unreachable.
- The external dead-man ping is sent only from a successful dispatcher tick.

## 14. Required tests

1. **Transition property tests.** Random sequences of events never produce a transition outside §4; terminal states absorb; the guard rejects every unlisted pair.
2. **Ledger concurrency.** N workers race to commit the same part; the fake platform sees exactly one request.
3. **Chaos suite** (gates every merge to engine code):
   - **Load:** 10,000 deliveries across fake connectors, covering every idempotency strategy and multi-part threads.
   - **Kill points:** `kill -9` at random points (before the attempt insert, after insert but before send, after send but before classify, after classify but before commit).
   - **Infrastructure faults:** Postgres restarts and network partitions.
   - **Platform faults:** commit-then-timeout, 429 storms, 5xx bursts, slow responses, delayed read-after-write on lookup.
   - **Assertions:**
     - the fake platform shows **≤ 1 post per part**;
     - every delivery ends in a terminal or resting state with a typed reason;
     - nothing past lateness is published automatically;
     - a log and payload scan finds no secrets.
4. **Connector contract kit** (every connector, in CI):
   - the manifest validates;
   - the error-mapping table is covered;
   - prepare is idempotent;
   - the declared reconcile strategy decides correctly against the fake platform;
   - `accepted` always carries an id;
   - limits match the official documentation recorded in the manifest.
5. **Time tests.** DST transitions for series; lateness boundaries; pre-due check timing.

## 15. Events emitted (outbox)

`delivery.scheduled`, `delivery.blocked`, `delivery.publishing`, `delivery.published`, `delivery.partially_published`, `delivery.failed`, `delivery.missed`, `delivery.needs_review`, `delivery.verified`, `delivery.vanished`, `delivery.possible_duplicate`, `delivery.taken_back`, `delivery.take_back_failed` (§13.3), `channel.unhealthy`, `channel.recovered`, `approval.requested`, `approval.approved`, `approval.changes_requested`.

Payloads carry ids, state, reason, platform ids and URLs, and timestamps. They never carry secrets. Events are written in the same transaction as the state change that causes them, then delivered by the outbox worker (webhooks, email, in-app) with retries and a delivery log.

## 16. Defaults

| Setting | Default |
|---|---|
| Dispatcher tick | 5 s (plus notify wake-up) |
| Claim batch | 100 |
| Max lateness | 60 min |
| Per-channel / per-workspace commit concurrency | 1 / 4 |
| Operation deadlines | text create 30 s; media chunk upload 120 s; status read 15 s |
| Sweeper interval / stale threshold | 30 s / 2 × deadline |
| Lookup absent reads | +60 s and +5 min after dispatch |
| Verify reads | +2 min and +24 h after acceptance |
| Pre-due checks | T−24 h and T−1 h (warn), T−30 min (gate) |
| Prepare lead | 0 for text-only; 2 min with images; YouTube 30 min; Instagram/Threads containers 10 min; TikTok 15 min |
| Transient retry backoff | 30 s, 2 min, 5 min, 10 min, 20 min (max 5) |
| Recurrence horizon | 60 days |
| Taking back a post the platform holds (§13.3) | requests accepted until 5 min before due; the job gives up 2 min before due |

## 17. Open questions (to settle from official docs before each connector ships)

1. How long does each `native_key` platform remember an idempotency key, and what does a replay return?
2. For `lookup` platforms, which read endpoint and fields give a reliable fingerprint match, and what does each read cost (some platforms bill reads)?
3. Which platforms give no read-back at all under the scopes we request? These get strategy `none` and `verification = unverifiable`.
4. Container and upload-session expiry per platform, so prepare leads stay safely inside them.
5. The exact reset time and window type (rolling or calendar) for each daily quota.
