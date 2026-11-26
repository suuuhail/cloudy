# Hosting facts: what the Hostinger plan really does

Answers to the open questions in [PLAN.md](PLAN.md) §2, measured on the real plan with the test app in [`spike/`](../spike/README.md). Each answer carries the date it was measured. Update this file, not the plan, when a fact changes.

**Status: first probe run 2026-11-12.** The test app is deployed at `cloudy.vernatix.com`. Most questions are answered. Still open: how late cron starts over a longer period (1), the cold-start delay (8), the 30-minute cron limit, SSH (9) and mail sign-in (10). Chrome (11, added 2026-11-17) was answered on 2026-11-26.

## Answers

| # | Question | Answer | Measured |
|---|---|---|---|
| 1 | Can a cron job run every minute, and how late does it start? | **Yes.** hPanel offers every minute, and the job ran its full 55 s with timers at most 6 ms late. How late each start is has not been measured yet: the cron job wrote its notes to a different folder than the web app reads (see "Surprises"); fixed in the test app, to be read after the next deploy | 2026-11-12 |
| 2 | Does a folder outside `hbuilds/` survive a deploy? Which one? | **Yes: `~/domains/cloudy.vernatix.com/cloudy-data`.** A marker written by the first build was still there four deploys later. Both the web app and cron can write to it | 2026-11-12 |
| 3 | MariaDB version; do all required database probes pass? | **MariaDB 11.8.9. All required probes pass**, including both ledger rules and a two-connection race (exactly one winner). Details below | 2026-11-12 |
| 4 | Does `sharp` install and run? | **Yes** (sharp 0.35.5 on Linux x64, glibc 2.34). 2000×2000 to 1080 px JPEG in 27 ms. Reads and writes JPEG, PNG, WebP, GIF, HEIF, TIFF. One thread | 2026-11-12 |
| 5 | Is FFmpeg usable (system or bundled)? How fast? | **No system FFmpeg; the bundled one runs** (FFmpeg 7.0.2 static, with libx264 and AAC). A 5 s 720p clip encoded in 0.65 s, 7.7× real time. **No ffprobe** on the server, so one must be bundled too, or FFmpeg itself used to read file details | 2026-11-12 |
| 6 | Largest upload the proxy accepts in one request | **At least 256 MB** (the largest tried; it took 123 s, so an upload that keeps flowing is not cut at 120 s). Speed was about 2 MB/s, limited by the sender's line | 2026-11-12 |
| 7 | Can 300 MB be downloaded inside the request limit? Do Range requests pass? | **Yes and yes.** 300 MB arrived complete in 111 s at 2.7 MB/s (the receiver's line), first byte after 0.25 s. A Range request came back as a proper partial answer | 2026-11-12 |
| 8 | Cold-start delay; how long until an idle app is stopped | **Stopped after roughly 4.5 to 8 minutes without requests** (270 s, 431 s, 446 s, 481 s seen), with a SIGTERM the app can catch. Cold-start delay not measured yet: the app was already awake when the probe ran | 2026-11-12 |
| 9 | Is SSH enabled on the plan? | Not known. The app's own user has no login shell (`/sbin/nologin`), which does not settle it. Check hPanel → Advanced → SSH Access | — |
| 10 | Can Node send mail through a Hostinger mailbox? | Ports 465 and 587 on `smtp.hostinger.com` are open from the server. Sign-in not tested (no mailbox set) | 2026-11-12 |
| 11 | Can a Chrome started from cron run here, how much memory does it use, and does contentrewards.com let it in? | **Yes** (Phoenix server, one run of `dist/browser-check.js` from cron, [browser-test.md](browser-test.md)). Chrome 153 started in 1.4 s with the server's own libraries. contentrewards.com loaded in 19.3 s with no bot check. Chrome used at most 550 MB in one process, and the test program 148 MB. **Closing Chrome took over 20 s** and it had to be stopped by force. The account's memory limit is still not readable from inside: the shared machine shows 256 GB and 48 CPUs. Hostinger's support pages give the Business plan 3 GB of memory and 120 processes *and threads* for all its websites. Thread use was not measured. hPanel's resource usage showed **CPU at 100% during the run**, and no process or memory limit reached (owner). So Content Rewards submissions can run on Hostinger itself (option A) | 2026-11-26 |

**Also measured (2026-11-12):**

- **Request time limit.** An answer that keeps sending data is not cut: a 150 s stream completed. A request that sends **nothing** is answered by the proxy with 504 after 120 s.
- **Outside network.** YouTube, Google sign-in, Instagram, LinkedIn (API and sign-in) and the dead-man-switch service are all reachable.
- **Where the server is.** Its host name in the report starts `in-mum-`, Hostinger's Mumbai (India) data centre, so requests the app sends leave from an Indian address. (Recorded 2026-11-15 from the 2026-11-12 report; hPanel shows the location too. See [ADR 0008](adr/0008-outbound-proxy.md).)
- **Outgoing ports.** Only 465 and 587 (to `smtp.hostinger.com`) and 443 (to the platforms) have been tried. Whether a proxy on another port can be reached has **not** been measured: Settings → System answers it once a proxy is set.
- **Timers inside cron:** at most 6 ms late over a 55 s run.
- **Limits:** 1,400 processes for the account; the memory limit could not be read from inside the app.
- **Build:** Hostinger builds on Linux x64 with Node 22.23.5 and npm 10.9.9; every module loaded at build time.
- **Database:** 14 connections opened at once without trouble (the user may hold 75). About 0.2 to 0.3 ms per small statement.

**Not measured yet:** the 30-minute cron limit and whether cron gets a signal before it is killed.

## Surprises that change the design

Each of these was found by the test and would have been a fault in Cloudy.

1. **The proxy sends a silent request to the app a second time.** When a request has had no answer for 60 s, the proxy drops its connection to the app and sends the same request again; at 120 s it gives the visitor a 504. The app saw each slow test request twice. **Rule: no web request may do work that must not happen twice, and none may stay silent for 60 s.** Publishing never runs inside a web request (it runs from cron), and a long answer must start sending early.
2. **The database closes a connection that sits idle for 20 s** (`wait_timeout`), and a lock held on that connection is lost with it. **Rule: a process that holds a lock uses its connection at least every few seconds** (a `SELECT 1` is enough), and the web app never keeps a connection it is not using.
3. **"Home" is two different folders.** For the web app the home folder is the domain folder; for a cron job it is the account folder above it. **Rule: Cloudy's data folder is always given as a full path in `DATA_DIR`, never worked out from the home folder.**
4. **More than one copy of the web app can run at once.** Two processes of the same build were alive together for minutes. **Rule: nothing the web app keeps in memory may be relied on** (sign-in attempt counts, "already running" flags): such things live in the database.
5. **The app is not given a port.** `PORT` is not set; Hostinger's own loader (LiteSpeed) connects the app through a socket of its own and reports every connection as coming from `127.0.0.1`. The app's listen call works unchanged.
6. **A stored column cannot be built from a `CHAR` column** (MariaDB error 1901). The ledger columns work with `VARCHAR(36)` ids. **Rule: id columns are `VARCHAR(36)` (or the native `UUID` type, to be tried), never `CHAR(36)`.**
7. **`UPDATE … RETURNING` does not exist** in MariaDB, as expected; `INSERT` and `DELETE … RETURNING` do. The port re-reads after an update.
8. **A lost race can be reported as a deadlock, not a duplicate** (found on the local MariaDB 11.8.9, 2026-11-13). When six connections open an attempt on the same part at once, exactly one wins every time, but a loser is refused with error 1213 (deadlock) as often as 1062 (duplicate). **Rule: when opening an attempt, the engine treats both the same way: someone else holds it, nothing was written, do not send.** Other transactions that hit a deadlock are retried, database work only, before any request leaves.
9. **A queue claim must sort by an indexed column** (same date). `… ORDER BY run_at LIMIT 1 FOR UPDATE SKIP LOCKED` read through the claim index locks one row. Sorted by a column without such an index, MariaDB locks every candidate row before it picks one, and a second worker finds nothing to claim.

## Database details (2026-11-12)

MariaDB 11.8.9. Server defaults already match what the engine expects: UTC, isolation level READ COMMITTED, utf8mb4.

| Setting | Value | What it means for Cloudy |
|---|---|---|
| `wait_timeout` | 20 s | See surprise 2 |
| `max_statement_time` | 120 s | No single statement may run longer |
| `max_user_connections` | 75 | Plenty for one web app and three cron jobs |
| `max_allowed_packet` | 1 GB | No practical limit on a row |
| `event_scheduler` | off | The database cannot run timed jobs itself; cron does |

Passed: row claiming with `SKIP LOCKED` (the second worker waited 1 ms), `NOWAIT`, named locks (freed 0.2 s after their connection dies), `WITH` queries, window functions, JSON, millisecond dates, composite foreign keys (a row pointing into another workspace is refused), check constraints, the native `UUID` type. The database user has all privileges on its own database only.

## Security checks

The probe makes these as a stranger would, without the access key.

| # | Question | Good answer | Answer | Measured |
|---|---|---|---|---|
| S1 | Does Hostinger hand out project files (`/.env`, `/package.json`, `/dist/…`, `/.git/config`) to anyone who asks for them by name? | None served | **None served.** Dot-files are refused by the web server itself (403); every other path reaches the app, which serves no files | 2026-11-12 |
| S2 | Does the app's own port answer from the internet, around the HTTPS proxy? | Closed | **There is no port to reach:** the app is connected through the loader's own socket (surprise 5). Not tested from outside for that reason | 2026-11-12 |
| S3 | Do connections to the app come only from Hostinger's proxy on the same machine? (`web.proxy` in the report) | Yes | **Yes:** all 33 connections came from `127.0.0.1` | 2026-11-12 |
| S4 | Which header carries the visitor's address, and can a visitor choose what it says? The probe sends a made-up address in `X-Forwarded-For`, `X-Real-IP` and `True-Client-IP` and reports what arrived (`visitorAddressHeaders` in the results; header names under `web.proxy` in the report) | One header the proxy sets itself; the made-up address is removed or pushed behind the real one | **Trust `X-Real-IP` only.** The proxy sets it itself and overwrote the made-up value. `X-Forwarded-For` kept the made-up address **first** and appended real ones after it (five addresses in all), so its first entry is the visitor's to choose. `True-Client-IP` passed through untouched and must never be trusted | 2026-11-12 |

If S1 fails, nothing secret may ever sit in the app folder, and the build must not write any there. If S2 fails or S3 is "no", set `HOST=127.0.0.1` in the environment variables, redeploy and check the site still answers; Cloudy then always listens on that address only. S4 decides how the sign-in attempt limit identifies a visitor: with the wrong header, either everyone shares one limit or anyone can dodge it.

## Gate

If question 1 or 2 fails, stop and choose a fallback (PLAN §2): an outside service that calls a protected tick URL every minute, or a Hostinger VPS.

## Known before the test (2026-11-12, read-only look at the site settings)

- `cloudy.vernatix.com` is its own website on the hosting account, type Node.js, created 2026-11-11.
- It currently serves a placeholder: a Vite static site built from another GitHub repository, branch `main`, with auto-deploy on. It has no server process, no environment variables and no runtime logs.
- Hostinger's build ran Node 22 with npm 10.9.9. Install took 42 s, the whole deploy 48 s.
- A deploy copies the build to a new version folder, switches `current` to it and re-syncs `public_html`.
- The GitHub account is already connected to Hostinger, so a new repository can be deployed the same way.
- Cron jobs and databases belong to the hosting account, not to one website.

## From local runs of the test app (this PC, not Hostinger)

These only show the app works. They say nothing about Hostinger.

- Type check and build pass. The bundles are `dist/server.js` (about 170 KB), `dist/cron-tick.js` and `dist/cron-long.js`.
- **Deploy rehearsal (2026-11-12):** a clean copy of exactly the repository's files installs with Node 22 and npm 10.9.9 without development packages, builds, starts, answers `/healthz`, and keeps every `/spike/api` route shut while no key is set. Both cron scripts run under Node 22. This was on Windows, so it does not prove the Linux builds of sharp and FFmpeg.
- Images, FFmpeg (system and bundled), network, uploads to 32 MB, a 32 MB download, Range requests, both timeout modes and both cron scripts ran correctly.
- The database probes have **not** been run anywhere: this PC has no MariaDB. Their first real run is on Hostinger. A probe that fails there may be a mistake in the probe, not a missing feature, so check the error text before drawing a conclusion.
