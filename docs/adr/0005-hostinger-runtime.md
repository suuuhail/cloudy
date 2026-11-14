# ADR 0005: How Cloudy runs on Hostinger

- **Date:** 2026-11-13
- **Status:** Proposed. Written by the AI session that built it; awaiting the owner's review.

## Decision

1. **One cron publisher, not two lanes.** `dist/engine-tick.js` runs the whole engine and the
   media worker. It claims new work for 55 seconds, then waits up to 20 minutes for an upload or
   conversion that is still running. The plan (§3.1) had a separate media lane; with Shorts and
   Reels only (files under about 70 MB) a long job is rare, and one lane means two publishers can
   never run side by side. Cost: while a long job runs past the minute, other posts wait for it.
2. **One lock per install**, named from `AUTH_SECRET`, held on its own database connection. A run
   that finds it taken ends at once.
3. **Health by heartbeat file.** The publisher rewrites `DATA_DIR/heartbeat/publisher.json` every
   10 seconds while it runs; `/api/healthz` fails when it is older than 90 seconds. A file and not a
   table, so a database outage does not also look like a dead publisher.
4. **One address.** With `MEDIA_PUBLIC_URL` empty and an https `APP_URL`, signed media is served
   by the main app at `/m/:token`; no second port is opened.
5. **`HOSTING=hostinger`** switches the website to "answers requests only" and refuses to start
   without an https address, a real database address, a full-path data folder and a setup key.
6. **Setup key.** While no owner exists, sign-up needs the `SETUP_KEY` value in a request header.
7. **Optional second database user** (`APP_DATABASE_URL`) for the running app; one user remains
   the default (owner decision 2026-11-13: not a strict rule).
8. **Migrations stay an explicit step** (`dist/migrate.js`), run once by cron or over SSH.

## Not decided here

The five open questions from the MariaDB port review, the engine spec wording for §6 and §13,
FFmpeg (D4), and plan items H2, H3, H6, H12 (`__Host-` cookie) and H15.
