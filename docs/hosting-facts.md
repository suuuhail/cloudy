# Hosting facts: what the Hostinger plan really does

Answers to the open questions in [PLAN.md](PLAN.md) §2, measured on the real plan with the test app in [`spike/`](../spike/README.md). Each answer carries the date it was measured. Update this file, not the plan, when a fact changes.

**Status: not yet measured.** The test app is built and passes locally (2026-11-12) but is not deployed.

## Answers

| # | Question | Answer | Measured |
|---|---|---|---|
| 1 | Can a cron job run every minute, and how late does it start? | — | — |
| 2 | Does a folder outside `hbuilds/` survive a deploy? Which one? | — | — |
| 3 | MariaDB version; do all required database probes pass? | — | — |
| 4 | Does `sharp` install and run? | — | — |
| 5 | Is FFmpeg usable (system or bundled)? How fast? | — | — |
| 6 | Largest upload the proxy accepts in one request | — | — |
| 7 | Can 300 MB be downloaded inside the request limit? Do Range requests pass? | — | — |
| 8 | Cold-start delay; how long until an idle app is stopped | — | — |
| 9 | Is SSH enabled on the plan? | — | — |
| 10 | Can Node send mail through a Hostinger mailbox? | — | — |

**Also measured:** request time limit (stream and silent), cron run limit, whether cron gets a signal before it is killed, timer accuracy inside cron, process and memory limits, database connections allowed at once.

## Security checks

The probe makes these as a stranger would, without the access key.

| # | Question | Good answer | Answer | Measured |
|---|---|---|---|---|
| S1 | Does Hostinger hand out project files (`/.env`, `/package.json`, `/dist/…`, `/.git/config`) to anyone who asks for them by name? | None served | — | — |
| S2 | Does the app's own port answer from the internet, around the HTTPS proxy? | Closed | — | — |
| S3 | Do connections to the app come only from Hostinger's proxy on the same machine? (`web.proxy` in the report) | Yes | — | — |
| S4 | Which header carries the visitor's address, and can a visitor choose what it says? The probe sends a made-up address in `X-Forwarded-For`, `X-Real-IP` and `True-Client-IP` and reports what arrived (`visitorAddressHeaders` in the results; header names under `web.proxy` in the report) | One header the proxy sets itself; the made-up address is removed or pushed behind the real one | — | — |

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
