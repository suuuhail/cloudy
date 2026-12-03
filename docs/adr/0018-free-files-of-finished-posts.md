# ADR 0018: Free the files of finished posts

- **Date:** 2026-11-29
- **Status:** Proposed. Drafted by an AI session at the owner's request (the Kitsch x Nic Vans campaign ended; its 30 videos, about 574 MB, could not be deleted: "Yes, plan it"). On 2026-11-29 the owner picked choice 1 C ("Hand + 30-day auto") and choice 2 placeholder ("Placeholder only"). The owner has not yet reviewed the whole record. **Changed by ADR 0019 (2026-12-03):** the 30 days of §5 are now each user's own setting on the Media page (default 30, or never), unused uploads go after those days too, and a campaign's files can be removed in one step.
- **Changes:** `docs/spec/media-page.md` (v2: the Free action, a new `use` value, automatic freeing, "Not built"); `docs/PLAN.md` daily job line (retention now means "free", run from the publisher's cron). Migration 0014.

## Context

A file stays on the server for as long as any post points at it. `DELETE /api/media/:id` refuses a file that a finished post had (409 `asset_in_history`, "kept for their history"), and Cloudy has no way to delete a post. So once a campaign ends, its videos stay forever and keep counting against the storage cap.

On 2026-11-29 all 48 scheduled posts of Kitsch x Nic Vans were cancelled. Its 30 videos (60 posts: 10 published, 50 cancelled) all ended as `kept`, and every delete was refused.

The refusal exists because the asset row is the post's record of what it posted: `piece_asset` and `part_asset` point at it, and the post's page shows its thumbnail and file facts. The **bytes** are another matter. Every finished state (`published`, `failed`, `missed`, `cancelled`) is terminal: `allowedActions()` (packages/shared/src/states.ts) offers no action from any of them that reads the file (`resume` and `skip_remaining` are for `partially_published` only, which is not terminal). Nothing in the engine or a connector opens a finished post's media again.

PLAN.md's daily job already lists "purge files 30 days after their last delivery", never built and left to the owner (media-page.md).

## Decision

1. **Free, not delete.** Freeing a file removes its bytes from `DATA_DIR/media` (the original, unless an identical upload in another workspace still uses it, and every fixed copy) and keeps the asset row, so every post that had it keeps its record. The row gets `freed_at` (migration 0014, nullable `DATETIME(3)` on `asset`). Name, size facts, duration, sha256 and the post's link to the live post stay.
2. **Only when every post that had the file is finished.** The same two queries as the delete (`piece_asset` and `part_asset` to a delivery not in `TERMINAL_STATES`) decide it; a file a post still waits on is refused with 409 `asset_in_use`, as today. The check and the mark run in one transaction under the content lock, as the delete does; the files are removed after commit.
3. **A freed file is never used again.**
   - `GET /api/media/:id/content` and the public `/m/:token` answer **410 Gone** for it.
   - An upload of the same file (same sha256) in the workspace **does not** dedupe to the freed row: it makes a new asset, so a new post never points at a file that is gone. (The `(workspace_id, sha256)` lookup in `saveUpload` skips rows with `freed_at`; the unique key, if there is one on those two columns, becomes `(workspace_id, sha256, freed_at)` or the lookup alone guards it; checked when built.)
   - A piece cannot be given a freed asset (`POST /api/pieces` and `PATCH` refuse it, 422 `asset_freed`).
4. **What the user sees.**
   - Media page: a fourth `use` value, `freed` ("File removed; the posts keep their record"), with 0 bytes, and a **Free** button on each `kept` file, behind a confirm naming the file, the space it frees and that it cannot be undone. A **Free all kept** button in the header, one request per file like Delete all unused, with an optional campaign filter so one finished campaign can be freed at once.
   - A post whose file was freed shows a plain placeholder where its thumbnail was, and its live link as before.
   - The storage meter, Settings and the owner's Users page count a freed file as 0.
5. **Automatic freeing, 30 days after.** A file is freed by itself once every post that had it is finished and the last of them finished more than 30 days ago (its delivery's last state change). Cloudy has no daily cron job today (only `engine-tick` and `submit-tick`, every minute), so this runs **inside the publisher's cron run, once a day**: a run that finds the last sweep more than 24 hours ago (a timestamp kept in the database) frees up to 50 files, under its own named lock, after the engine's work for that minute, the same place the Fix button's video work already runs. That needs no new hPanel step. The sweep is media code (`src/media/`), not engine code: it never reads or changes a delivery, only asks whether all of a file's deliveries are terminal, with the same query as rule 2. Each automatic free goes in the server log with the asset id (no file name). Nothing warns before it; the Media page says "Files of finished posts are removed 30 days after their last post." Files whose posts finished more than 30 days before this ships are freed by the first sweep. The Kitsch x Nic Vans videos (posts cancelled 2026-11-29) are freed by hand with Free all kept, or by the sweep from about 2026-12-29.
6. **Route:** `POST /api/media/:id/free` → 200 with the asset (now `use: "freed"`); 409 `asset_in_use`; 404. Session, or an API key with `media` (so cloudy-push could free a finished batch later; not added to it now).

## To decide (the owner)

1. ~~How files get freed~~: **decided 2026-11-29, C: both**, by hand (rule 4) and automatically after 30 days (rule 5).
2. ~~Thumbnail~~: **decided 2026-11-29, placeholder only.** Nothing of the file is kept on disk; a freed post shows the plain placeholder of rule 4.

## Consequences

- Finished campaigns stop costing storage, and the Kitsch x Nic Vans videos can be freed as soon as this ships.
- A freed post cannot be re-posted from Cloudy; the clip must be uploaded again (it then gets a new asset).
- Engine code does not change: no state, transition or connector reads a freed file. The new route, the upload dedup change and the media list are media code, and need tests: freeing refused while any post waits; content and `/m/` answer 410; same-sha upload after freeing makes a new asset; a piece refuses a freed asset; storage counts drop; the original survives while another workspace's identical upload uses it.
- Ships as the next upload folder (26) with migration 0014.
