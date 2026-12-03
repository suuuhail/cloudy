# ADR 0019: Clean up a campaign, choose how long files stay, and clear old post records

- **Date:** 2026-12-03
- **Status:** Proposed. Drafted by an AI session at the owner's request (2026-12-03: "delete all the media that is tied to a specific campaign, even if they are scheduled"; "cancel all the scheduled posts in bulk, in the campaigns section"; "set the delete after -- days in the media page, default 30"; "all the additional data used by the server for the posts other than the media files deleted automatically in 30 days"). The owner answered the open questions the same day (below). The owner has not yet reviewed the whole record.
- **Builds on:** ADR 0018 (free the files of finished posts), which ships in the same upload folder (26, migration 0014).
- **Changes:** ADR 0018 §5 (the 30 days become a setting, and unused uploads are included); `docs/spec/campaigns.md` (new rules 10 and 11; "a campaign never changes a delivery's state" now reads "the label never does"); `docs/spec/media-page.md` (v2); `docs/PLAN.md` daily job line.

## The owner's answers (2026-12-03)

1. **Old post records:** behind-the-scenes records only. The post itself stays listed in Cloudy (title, caption, time, final state, live link).
2. **Unused uploads** are deleted automatically too, N days after they were uploaded.
3. **Cancel in bulk** cancels everything of the campaign that has not gone out, drafts included.

## Decision

### 1. Cancel every post of a campaign that has not gone out (Campaigns section)

A **Cancel all not yet posted** button on a campaign's page. It is the person's own **Cancel**, pressed once for every post that carries the campaign and is not finished (every state except published, failed, missed and cancelled), through the same function as the delivery's Cancel button (`applyDeliveryAction`, one transaction per post), so every engine rule holds for each one:

- a draft or a scheduled post is cancelled at once;
- a post YouTube already holds for its time is **taken back** first (ADR 0014) and cancelled when that finishes;
- a post that is publishing right now **stops after the current part** (engine.md §13.2);
- a post the engine is working on (an open attempt), a partly published post or a "needs review" post with a live part is **not** cancelled; it is listed back with its reason, and the person decides on the post's own page.

Posts already live stay live. Nothing is sent to a platform except the take-backs. The label itself still changes nothing: the button only chooses *which* posts the person's Cancel applies to. The engine never reads the campaign. Session only (no API key), like removing a campaign.

`POST /api/campaigns/:id/cancel-posts` → `{ cancelled, takingBack, stopping, refused: [{ deliveryId, title, reason }] }`. `GET /api/campaigns/:id/clean-up` gives the counts for the confirm dialog.

### 2. Remove a campaign's files (Media page), even when its posts are scheduled

The Media page gets a **campaign filter** (removed campaigns included, shown as removed, since a finished campaign is usually removed from the list) and, with a campaign chosen, **Remove this campaign's files**. One request does, in order:

1. rule 1 for that campaign (every post not yet posted is cancelled);
2. marks every file of the campaign's posts **to be freed** (`asset.free_requested_at`), except a file that a post of another campaign (or of no campaign) still waits on: that one stays, and is counted back as "shared";
3. frees (ADR 0018) every marked file whose posts are all finished now.

A file whose post is still being taken back or stopped is freed by the next publisher run once that post is finished (every run, not daily: at most 50 files a run). Posts already published keep their record and live link; their file is removed from Cloudy as in ADR 0018. Session only.

`POST /api/campaigns/:id/remove-files` → `{ cancelled, takingBack, stopping, refused, freed, freedBytes, waiting, shared }`.

### 3. How long files stay: a setting on the Media page

Each user sets **Remove files automatically after N days** on their own Media page: 1 to 365, or **Never** (0). New and existing workspaces start at **30** (`workspace.media_keep_days`). Once a day:

- a file whose posts are **all finished** is freed (ADR 0018) N days after the last of them finished. "Finished" is the delivery row's last change (`delivery.updated_at`): the move to a finished state, or a later verification read, which only makes the wait longer, never shorter;
- an upload **no post uses** is deleted (as the Delete button does) N days after it was uploaded.

This replaces ADR 0018 §5's fixed 30 days. It runs in the publisher's cron once a day (§5).

### 4. Old post records, 30 days after a post finished

A post that **finished more than 30 days ago** (published, failed or cancelled, by `delivery.updated_at`) keeps its row, its parts (with the live post's id and link), its campaign, its Content Rewards submission and its **last** state change (how it ended). Removed:

- its attempts (the request log: outcome, error, response excerpt);
- every state change but the last one;
- its leftover engine jobs and timers, and its finished take-back records.

**Missed** posts keep everything: "Publish now" is still offered for them (engine.md §4), and a new attempt should not start from an empty log. Freed files of a missed post make that "Publish now" fail with a clear message instead (`media_freed`, 409).

Also removed, by age alone:

- events older than 30 days that the notification projector has already read, and with them their **bell notifications** (the foreign key cascades);
- expired connect links (`oauth_state`), expired sign-in verifications, and password-reset links that expired or were used more than 30 days ago.

Kept: piece and post rows, captions, the `clientRef` guard (cloudy-push relies on it never to post a batch twice), Content Rewards submissions (their screenshots already go after 14 days), API keys, campaigns, channels, users and invites.

The attempt and state-change tables are append-only, and their delete guards open only for `@cloudy_maintenance = 'on'`. The housekeeping sets it on a database connection of its own that it closes afterwards (as `auth/remove-user.ts` does), and `test/integration/review-roles.test.ts` lists it as the second module allowed to.

### 5. When it runs

Cloudy has no daily cron job (only `engine-tick` and `submit-tick`, every minute). The publisher's run, after the engine's minute, does the daily work when the last daily run finished more than 24 hours ago (a timestamp in the new `maintenance_run` table). It runs inside the publisher lock, so two runs never do it at the same time. Each daily step works in batches and stops at a time budget; a day whose work did not finish continues on the next run. Locally the server process does the same once a minute, one run at a time. A failure never stops publishing; it goes to the server log with ids only.

This is maintenance code (`src/maintenance/`, `src/media/retention.ts`, `src/campaign-clean-up.ts`), outside `engine/`. It never moves a delivery: rules 1 and 2 call the person's Cancel; rules 3 and 4 only read delivery states.

## Consequences

- A finished or abandoned campaign can be cleared from Cloudy in one step, scheduled posts included, and storage frees itself after the days the user chose.
- The database stops growing with every post's request log and every notification.
- A post's page shows fewer details after 30 days: no request log, only its final state change. If a post ever needs looking into, it must be within 30 days of when it finished.
- A post whose file was freed cannot be posted again from Cloudy; the clip must be uploaded again.
- The owner reviews `src/maintenance/housekeeping.ts` line by line before deploying: it deletes ledger rows.
- Migration 0014 (with ADR 0018): `asset.freed_at`, `asset.free_requested_at`, the workspace's file dedupe now ignores freed files, `workspace.media_keep_days`, table `maintenance_run`.
