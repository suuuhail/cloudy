# Cloudy: plan of action

*Working name "Cloudy" (folder `cloudyy`, domain `cloudy.vernatix.com`). Written 2026-11-12; scope changed the same day to a single owner (ADR 0004). Opened on 2026-11-15 to people the owner invites, each with their own workspace ([ADR 0009](adr/0009-invited-users.md), proposed).*
*Inputs: the CloudClipp scheduler code as it stands at milestone M1 (engine, Instagram, YouTube, Sandbox, web app), `docs/spec/engine.md`, official Hostinger documentation (sources at the end) and the Hostinger Business plan limits supplied by the owner.*

---

## 0. The short version

**What Cloudy is.** It is the CloudClipp posting scheduler, re-engineered to run on a **Hostinger Business web hosting** plan at `cloudy.vernatix.com`, for **you and the people you invite**. Each person signs in to their own account and connects as many social accounts as they like under Channels: several YouTube channels, several Instagram accounts, several LinkedIn profiles, and more platforms later. The publishing promise stays the same: every post goes out **once**, on time, and if it can't, you hear about it before it was due.

**Why build it.**

1. **No more reconnecting every 7 days.** A hosted app on a real domain uses a Google OAuth app in "In production" status, whose tokens do not expire weekly.
2. **Always on.** It publishes while your PC is off, and Instagram can fetch media straight from the domain, so the local tunnel goes away.
3. **Campaign labels.** Every post can carry a campaign name you manage yourself, so your AI can tell which campaign a video or Short belonged to ([spec/campaigns.md](spec/campaigns.md)).

**How it is deployed.** The code lives in one private GitHub repository. Pushing to `main` makes Hostinger build and deploy it. Nothing is deployed any other way, and the Hostinger plugin is not used (§3.7).

**Hostinger facts that shape the design** (details in §2):

| Hostinger fact | What Cloudy does about it |
|---|---|
| Node apps run **on demand** and are stopped after idle; "queue workers, bots and endless timers stop" on deploy or restart | The web app does no background work. **The publishing engine runs from cron**: a worker starts every minute and runs for about 55 seconds |
| **No PostgreSQL** on web hosting; MariaDB/MySQL on `127.0.0.1:3306` | Move the data layer from Postgres to **MariaDB** (decision D1) |
| **One port** (`process.env.PORT`); no second listener | Serve the API, web app and signed media URLs from one process and one port |
| Each HTTP request is **stopped after 120 s**; no inbound WebSockets | **Chunked, resumable uploads**; the UI polls, as it already does |
| `hbuilds/` and `public_html` are **wiped on every deploy** | Media and logs live in a data folder **outside** `hbuilds/` (to verify in Phase 0) |
| Cron jobs: one command each, ≤ 255 characters, killed after 30 min, env vars not loaded unless `--env-file` is passed | Short wrapper commands; long uploads are resumable and pick up again on the next run |
| FFmpeg availability **unknown** | "Check, don't fix" for video by default; transcoding only if Phase 0 proves FFmpeg works |

**Decisions** (details in §10):

| # | Decision | Status |
|---|---|---|
| D1 | Database | ✅ **Decided 2026-11-12: MariaDB on the same Hostinger plan.** Supabase Postgres was rejected: a second vendor, internet latency on every query, free-tier limits |
| D2 | Repository and deploys | ✅ **Decided 2026-11-12: one private GitHub repository; Hostinger deploys on push.** No Hostinger plugin |
| D3 | Who uses it | **Changed 2026-11-15 (proposed): you and the people you invite** ([ADR 0009](adr/0009-invited-users.md)). Invite links, your platform apps shared by everyone, a Users page with storage caps. Each person has their own workspace. Replaces "a single owner" (ADR 0004) |
| D4 | Video fixing | Open until Phase 0: **check only** (reject a bad file with a clear reason) unless FFmpeg runs on the plan |

**Timeline** (one person with AI coding agents; add a 30–50% buffer):

| When | Phase | Done when |
|---|---|---|
| Day 0 | Quick win | Google consent screen moved to "In production" (no more 7-day expiry) |
| Days 1–2 | **0. Hosting test** | Every unknown in §2 answered on the real plan |
| ✅ 2026-11-12 | **1. Project setup** | App code, specs and rules in the repo; campaigns built; tests green. Left: rename to Cloudy |
| Weeks 1–2 | **2. MariaDB port** | All existing engine, connector and API tests pass on MariaDB |
| Weeks 2–3 | **3. Hostinger runtime** | Cron-driven engine publishing to Sandbox, Instagram, YouTube and LinkedIn from `cloudy.vernatix.com` |
| Weeks 3–4 | **4. Move in** | Your real channels connected on the hosted app, alerts by email, backups, API keys for your own programs and AI ([ADR 0011](adr/0011-api-keys.md)) |
| After 4 | **4b. Invited users** (ADR 0009) | People you invite sign up, connect their channels through your apps and post; the isolation tests pass |
| Weeks 2–4 (parallel) | **5. Cloudy design** | Rebranded, custom-designed UI |
| Later, optional | **6. Extras** | Google verification, more platforms |

---

## 1. Goals and non-goals

**Goals**

- Publish to **YouTube, Instagram, LinkedIn and Facebook Pages** (ADR 0015) from your account, and from the accounts of people you invite, with **many channels per platform**, with the engine guarantees from `docs/spec/engine.md` (G1 at-most-once, G2 on time, G3 never silent, G4 no surprise backlog, G5 secrets stay secret).
- Run entirely on the **existing Hostinger Business plan**: no VPS, no Docker, no Redis, no second paid service.
- End the 7-day Google reconnects.
- **Campaign labels** on every post, readable by your AI.
- A **custom Cloudy look**, not a re-skinned CloudClipp.

**Non-goals:** open sign-up (a temporary guest demo is not a sign-up and is in scope: ADR 0023), teams and clients (people you invite are in scope, each in their own workspace: ADR 0009), billing, approvals, analytics, AI captions, posting adapters, and platforms other than YouTube, Instagram, LinkedIn, Facebook Pages and Sandbox for now (§8). CloudClipp's business plan (`../docs/PLAN.md`) does **not** apply to Cloudy. Only the engine spec and the code carry over.

---

## 2. What the Hostinger Business plan gives us

**Plan limits** (owner's hPanel): 200 GB disk, 3 GB RAM, 2 CPU cores, 600,000 inodes, 120 processes, 100 websites, unlimited bandwidth. These are **shared by every site on the plan**.

**From Hostinger's documentation** (sources at the end):

| Topic | Fact | Source |
|---|---|---|
| Node.js sites | Business allows **5 Node.js websites**; process limit 120 and 60 entry processes, shared by all sites. Threads count toward the 120 | Node.js limits page |
| Run model | Apps "run on demand"; after a period without traffic the process is stopped and the next request starts it again. A crashed app is restarted automatically | Node.js overview |
| Background work | "Queue workers, bots and endless timers stop when the app is deployed or restarted" | Node.js limits page |
| Ports | Listen on `process.env.PORT`; apps "can't listen on their own ports" | Express guide; limits page |
| Requests | **120 s** per request; inbound WebSockets not supported (outgoing are fine) | Node.js limits page |
| Versions | Node 18, 20, **22 (default)** and 24; npm, yarn or pnpm (no Bun) | Build settings |
| Build | Install and build steps each get **15 minutes**; entry file must be `.js`, `.mjs` or `.cjs`; deploy from GitHub (auto-redeploy on push), an archive or the editor | Build settings; creating an app |
| Env vars | Set in hPanel (or import a `.env`); injected into build and runtime; saving redeploys | Environment variables |
| Filesystem | Files in `hbuilds/` and `public_html` "are overwritten on every deployment"; the live app is `~/domains/{domain}/hbuilds/current/nodejs` | File structure |
| Cron | One command per job, ≤ 255 characters, no `%`, **stopped after 30 minutes**, UTC schedule. Node path `/opt/alt/alt-nodejs22/root/bin/node`. Env vars are **not** loaded unless you pass `--env-file=…/hbuilds/config/.env` | Node.js cron article |
| Database | MySQL databases in hPanel (MariaDB on web hosting); connect to **`127.0.0.1`**, port 3306, localhost-only by default. Business: 150 databases, 3 GB each. **No PostgreSQL** | Databases page; PostgreSQL article |
| Network | All outgoing ports are open **except 0 and 25** (so no direct port-25 mail; use SMTP on 465 or 587) | Open ports article |
| Logs | Runtime logs cover only the latest deployment, up to 5,000 lines | Runtime logs |
| Mail | Server sendmail on Business: 10 per minute, 100 per day | Plan parameters |

**Unknowns that Phase 0 must answer on the real plan:**

1. Can a cron job run **every minute** (`* * * * *`)? The docs show it as an example but state no minimum.
2. Does a folder in the home directory **outside `hbuilds/`** survive redeploys, and can both the web app and cron processes write to it?
3. **MariaDB version.** We need ≥ 10.6 for `SKIP LOCKED`, and confirm `INSERT … RETURNING`, generated columns and window functions.
4. Does `sharp` install and run during the Hostinger build?
5. Is **FFmpeg** on the server? If not, can an `ffmpeg-static`/`ffprobe-static` binary run (exec permission, CPU limits)?
6. What is the largest **request body** the proxy accepts? This sets the upload chunk size.
7. Can an outside fetcher download a **300 MB** file from the app within the 120 s request limit? Instagram pulls media from our URL.
8. How long is the **cold start** after idle, and does the idle stop ever kill a request in flight?
9. Is **SSH** enabled on the plan? (Needed for `npm run migrate` and backups.)
10. Does SMTP through a Hostinger mailbox work from Node?

**Gate:** if (1) or (2) fail, stop and choose between (a) an external scheduler that calls a protected `/internal/tick` URL every minute, or (b) moving to a Hostinger VPS, where CloudClipp runs almost unchanged on Postgres.

---

## 3. Architecture on Hostinger

### 3.1 Processes

```
                        cloudy.vernatix.com (HTTPS, Hostinger proxy)
                                      │
               ┌──────────────────────▼───────────────────────┐
               │ web  (Node.js website, on demand, PORT)      │
               │  /api/*        Hono API + Better Auth        │
               │  /m/:token     signed media for Instagram    │
               │  /*            Cloudy SPA + public pages     │
               │  never runs background work                  │
               └──────────────────────┬───────────────────────┘
                                      │ writes rows
                          ┌───────────▼───────────┐
                          │ MariaDB 127.0.0.1     │  the only stateful service
                          └───────────▲───────────┘
          ┌───────────────────────────┼────────────────────────────┐
┌─────────┴──────────┐   ┌────────────┴───────────┐   ┌────────────┴───────────┐
│ cron: engine-tick  │   │ cron: media-lane       │   │ cron: daily            │
│ every minute       │   │ every minute           │   │ once a day             │
│ lock, then loops   │   │ lock, then one long    │   │ backups, retention,    │
│ ~55 s: sweeper,    │   │ job: resumable upload, │   │ token refresh sweep,   │
│ dispatcher every   │   │ probe; stops at 25 min │   │ log rotation           │
│ 5 s, commits on    │   │ and resumes next run   │   │                        │
│ the second         │   │                        │   │                        │
└────────────────────┘   └────────────────────────┘   └────────────────────────┘
```

- **web** is stateless. A new schedule, a "publish now" or an edit is just a database write. The engine picks it up within 5 seconds while a tick is running, and at most about 60 seconds otherwise.
- **engine-tick** starts every minute and takes a database lock (`GET_LOCK('cloudy:engine', 0)`). If the previous tick still holds the lock, the new one exits at once. Otherwise it runs the existing loops for about 55 seconds:
  - the sweeper runs first, as engine.md §13.6 requires;
  - the dispatcher runs every 5 s;
  - commits are short: text or image creates, container publishes, status reads.
  
  For a commit that falls due inside the current minute, it **sleeps until `due_at`** and then commits, so posts go out within seconds of their time, not "at the next cron".
- **media-lane** handles the long work: YouTube resumable uploads (prepared about 30 min ahead), Instagram video containers, and media probing. It holds its own lock and stops cleanly at 25 minutes, before Hostinger's 30-minute kill. The upload session URL is already saved in `prepared_ref`, so the next run resumes the upload instead of restarting it.
- **daily** runs the database dump and media backup, media retention (free a file's bytes the user's chosen days, 30 unless changed, after the last of its posts finished, keeping the posts' records; delete unused uploads after the same days; ADR 0018, 0019), the 30-day housekeeping of post records (attempts, all but the last state change, read events and their notifications, expired links; ADR 0019 §4), the proactive token-refresh sweep and log rotation. Retention and housekeeping run once a day from the publisher's cron, after its minute.
- **Cron commands** stay under 255 characters by calling a tiny wrapper script kept in the home directory, for example `~/cloudy/bin/tick.sh`. The wrapper runs `node --env-file=… dist/engine-tick.js`.
- **Process budget:** web, two cron workers and the occasional daily job. That is about 40 threads of the 120-process allowance, leaving room for the other sites on the plan.

### 3.2 Database: Postgres to MariaDB (D1, decided 2026-11-12)

The engine's safety comes from **database invariants**, not from Postgres itself. MariaDB can enforce each one in another way:

| CloudClipp uses (Postgres) | Cloudy uses (MariaDB) |
|---|---|
| Partial unique indexes for ledger rules I2 and I3 (`UNIQUE(part_id) WHERE outcome IN …`) | **Generated columns** that hold `part_id` only when the outcome is open (or successful), with a UNIQUE index on each. MariaDB allows any number of NULLs, so the rule is identical |
| `FOR UPDATE SKIP LOCKED` | Same syntax (MariaDB ≥ 10.6) |
| pg-boss job queue | A small **`engine_job` table** claimed with `SKIP LOCKED` by the cron workers. Queue retries stay off; the engine owns retries |
| `LISTEN/NOTIFY` wake-ups | Not needed. The tick polls every 5 s; "publish now" sets a `wake_at` row the tick checks |
| `pg_advisory_xact_lock` (credential refresh, owner bootstrap, migrations) | `GET_LOCK(name, timeout)` / `RELEASE_LOCK`, plus the existing version compare-and-set |
| Row-level security plus three roles (owner, app, worker) | **No RLS in MariaDB.** With a single owner there is one workspace, so there is no other tenant to leak to. The `workspace_id` columns, the workspace filter on every query and the composite `(workspace_id, id)` foreign keys stay as they are (removing them would be more work and more risk than keeping them). Use a separate migration user and runtime user if hPanel allows two users on one database. **Since ADR 0009 there are several workspaces:** the workspace condition on every statement, checked under the whole test suite, is what keeps them apart |
| `uuid`, `timestamptz`, `jsonb` | `CHAR(36)` (or `BINARY(16)`), `DATETIME(3)` stored in UTC with the session time zone forced to `+00:00`, `JSON` |
| `UPDATE … RETURNING` (19 call sites use `returning`) | `INSERT … RETURNING` works in MariaDB; for UPDATEs, update then re-read inside the same transaction |
| `ON CONFLICT` (6 call sites) | `ON DUPLICATE KEY UPDATE` or `INSERT IGNORE` |
| Postgres READ COMMITTED default | Force **READ COMMITTED** per session to match the engine's assumptions. Wrap engine transactions in a **deadlock retry** (database work only, before any request leaves) |
| `embedded-postgres` for dev and tests | A pinned **portable MariaDB** at the same version as Hostinger, started by `npm run db:start` |
| Kysely + `pg` | Kysely `MysqlDialect` + `mysql2`; Better Auth on its MySQL adapter |

Scale check: the 3 GB per-database cap holds years of one owner's deliveries and attempts. With invited users (ADR 0009) it is shared by everyone, so divide by the number of users. The daily job prunes old `event` rows and log tables.

**Rejected alternative** (record it in ADR 0002): an external Postgres (Supabase) reached over the open outbound ports. RLS and most SQL stay as they are, but pg-boss and LISTEN still have to go, every query crosses the internet, and the free tier's limits and pausing rules become part of your reliability.

### 3.3 How the engine guarantees survive cron

- **At most once (G1)** never depended on the process staying alive. The attempt row is committed before any request leaves, and an unknown outcome is reconciled, never re-sent. A cron process killed at minute 30, or mid-deploy, is exactly the "kill -9" case the chaos suite already covers.
- **On time (G2):**
  - YouTube uses **native scheduling**: upload about 30 minutes ahead, then set `publishAt`, so the video goes live even if Hostinger is down at the due time.
  - Instagram uses a prepare lead of 10 minutes plus the sleep-until-due commit.
  - The target is **≤ 10 s late** for text and image commits, plus Instagram's own processing time.
- **Never silent (G3):** `/healthz` fails if no tick has run in the last 90 s. Each tick also pings an **external dead-man switch** (Healthchecks.io free tier), which emails you if cron stops.
- **No surprise backlog (G4):** unchanged. Anything past `due_at + max_lateness` becomes `missed`, with one digest alert.
- **Spec change:** engine.md §6 (dispatcher) and §13.6 (health) get a "Cloudy on Hostinger" section. A human writes or approves it, as CLAUDE.md requires.

### 3.4 Media

- **Storage:** `DATA_DIR` points outside `hbuilds/`, for example `~/cloudy-data/{media,logs,backups}`, once Phase 0 confirms the path survives redeploys. The dashboard shows how much disk the media uses.
- **Uploads:** one request per file, as today. **Decided by the owner 2026-11-13:** Cloudy is for Shorts and Reels, typically under 70 MB, so chunked, resumable uploads are not built. Phase 0 measured a 64 MB upload at 36 s and 256 MB accepted in one request, and an upload that keeps flowing is not cut. A file is limited to 256 MB (the largest size proven). The existing `UploadInspector` (hash, magic-byte type detection, size caps) runs over the file as it arrives; because files are stored by their hash, an upload that the proxy or the browser sends twice ends up as one file. Revisit only if long videos are ever wanted.
- **Serving to Instagram:** `GET /m/:token` on the main domain, with short-lived signed tokens and `Cache-Control: no-store`. Because the app is public on HTTPS, the separate media port and the tunnel from CloudClipp are no longer needed. The T−30 min reachability check also warms a cold app before Instagram fetches. If Phase 0 shows large files time out, switch Instagram video to **resumable upload** (we push the bytes) instead of URL pull.
- **Probe and fix:**
  - **If FFmpeg runs**, keep probe plus fixes, with one job at a time, two threads and a timeout.
  - **If it does not**, probe images with `sharp` and videos with a pure-JS MP4 parser (duration, size, codec, aspect). Files that break a platform rule are **blocked at compose time** with a plain reason ("Reels must be 9:16 and under 15 minutes"), never at publish time.

### 3.5 The owner, invited users, many channels

Changed on 2026-11-15 by [ADR 0009](adr/0009-invited-users.md) (proposed), which replaces ADR 0004.

- **The owner.** The first account created becomes the owner.
- **Claiming a public install.** On the open internet, "first to sign up owns it" is a race. The hosted app therefore asks for a one-time **setup key** (an hPanel environment variable) on the sign-up screen. Without it, nobody can create the owner.
- **Invited users.** After that, an account can only be created with an **invite link** the owner makes on the Users page. Each link works once, for 7 days, and can be revoked. A database rule refuses any other new user. Each person gets their own workspace, and nobody sees anyone else's posts, channels or media.
- **Temporary guests** ([ADR 0023](adr/0023-temporary-guests.md), proposed; off by default). A visitor can try Cloudy without an account for 24 hours, in a private workspace with three pretend channels. A guest reaches no real platform, may use only a fixed list of endpoints, and is deleted when the time is up. The same database rule accepts a guest only once an owner exists and only with a demo that has not ended.
- **The Users page** (owner only) lists users and open invites. It can disable, enable or delete a user, set a user's storage cap (5 GB unless changed), and make a one-time password reset link while Cloudy sends no email.
- **Many channels per platform.** A channel is one connected account. The database allows any number per platform, one row per external account:
  - **YouTube:** press Connect once per channel and pick the Google account or brand channel each time. All channels share your one Google OAuth client, and its daily upload allowance.
  - **Instagram:** add each of your professional accounts as an Instagram Tester on your Meta app (owned by your business portfolio, Unified login setup), generate a token for each, then connect each one (§5, ADR 0006).
  - **LinkedIn:** sign in once per LinkedIn account; each profile becomes its own channel, all through your one LinkedIn app (§5a).
  - The composer's channel picker lists them all, so one post can go to several at once.
- **Platform apps** are yours: your own Google Cloud project and LinkedIn app, entered once in Settings and stored in the vault, and your own Meta app, which stays in Meta's dashboard. **Everyone you invite connects through them.** Only you see and change them. Everyone shares their limits, such as YouTube's 100 uploads a day. Instagram for an invited person needs their account added as an Instagram Tester on your Meta app, and is not self-service until Facebook Login for Business is built (ADR 0009 §2).
- **Email** goes through a Hostinger mailbox over SMTP 465 or 587, to you only: blocked, missed, needs review, reconnect needed, possible duplicate, with a daily digest instead of a flood. Mail to invited users is not planned yet.

### 3.6 Security

- Everything in CLAUDE.md's engineering rules still holds, except row-level security (§3.2).
- **Key-encryption key:** `CLOUDY_KEK` lives in hPanel env vars. It sits on the same server as the database; keep an **offline copy** in your password manager, because losing it means reconnecting every channel.
- **Sessions:** Better Auth server sessions, httpOnly SameSite=Lax cookies, an Origin check, rate limits on sign-in and reset, a strict CSP and security headers. Turn on TOTP two-factor for the owner account, because the sign-in page is public.
- **Payloads and logs carry ids only.** Logs go to `DATA_DIR/logs` with daily rotation, because Hostinger keeps only 5,000 runtime lines.
- **Only the proxy may reach the app.** Phase 0 checks whether the app's port answers from the internet and whether Hostinger hands out project files by name ([hosting facts](hosting-facts.md), S1–S3). If the proxy connects from the same machine, the app listens on `127.0.0.1` only. Nothing secret is ever written into the app folder.
- **Errors tell strangers nothing.** A caller who is not signed in gets a plain "failed", never a message from the server's insides.

**Security review, 2026-11-12.** Two rounds over the whole repository found nothing critical or high. What was fixed is in the specs (first-run §10–12, connectors §5, the YouTube upload rule). What was **left for the hosted launch**, because each needs a decision or belongs with the work of that phase:

| # | Open item | Why it waits | Phase |
|---|---|---|---|
| H1 | **Setup key** for creating the owner | Until it exists, whoever reaches a fresh public install first owns it. The app must not go public without it. Built. Since ADR 0009 it covers the first account only; later accounts need an invite | 3 |
| H2 | **Sign-in attempt limit** that does not depend on the visitor's address, kept in the database | Needs hosting fact S4 (which header carries the address) and a choice between locking and slowing down | 3 |
| H3 | **Two-factor sign-in**, "sign out everywhere", change password, and a session life shorter than 30 days | New screens and a spec change. **Strongly recommended before you invite anyone** (ADR 0009): your account controls everyone's platform apps | 3–4 |
| H4 | **Done in the port** (each statement names its workspace; a check under the whole test suite fails any that does not, see `app/apps/server/test/helpers/README.md`). Original item: `workspace_id` in **every** engine query (about 90 places in `engine/actions.ts`, `pieces.ts`, `commit.ts`, `reconcile.ts`, `progress.ts`, `transition.ts`, `load.ts`, `timers.ts`, `jobs.ts`, `events/`). Also: cap the size of a draft's settings and the number of parts made from them | Not exploitable: each uses an id read from a workspace-filtered row, and there is one workspace. Engine code, so it is done and reviewed with the port, which rewrites these queries anyway | 2 |
| H5 | MariaDB replacements for three Postgres guards: the one-owner trigger, the workspace default on events, the append-only tables | Part of the port | 2 |
| H6 | **Key change without reconnecting:** accept an old encryption key beside the new one, re-encrypt, and check at start that the key matches the stored data | A mistyped key in hPanel would otherwise only show when a post is due | 3 |
| H7 | Sandbox off unless switched on, on a public install | The spec says on by default; Phase 3 wants it on for the 7-day test, then off | 3–4 |
| H8 | Bounds on a video conversion (output size, length, CPU threads) | Only matters if decision D4 keeps FFmpeg | 3 |
| H9 | Tell the platform to cancel its permission when a channel is removed; bind each stored secret to its owner row | Small gains; each needs a spec line | 4 |
| H10 | Instagram token in a header instead of the address, if Meta's documentation allows it | To confirm in Meta's documentation | 4 |
| H11 | **Engine lock name derived from a secret**, and an alert when ticks keep being skipped | Lock names are shared by every database on the server; another account that guessed `cloudy:engine` could stop publishing. The test app already does this | 3 |
| H12 | Serving the web app: fall back to the app page only for paths without a file extension; never cache the page itself, cache `/assets/` for good; `__Host-` cookie name | Part of the one-port serving work | 3 |
| H13 | Refuse to start on a public address with development defaults (database password, plain http) | The settings change with the port | 2–3 |
| H14 | The same file-permission rule (`umask 077`) in the cron programs; check the proxy can still reach the app if Hostinger gives it a socket file instead of a port | The cron programs do not exist yet | 3 |
| H15 | The bundled FFmpeg is downloaded at install time with no checksum, and Hostinger's npm 10 runs every package's install script | Only the hosting test uses it. If decision D4 keeps FFmpeg, fetch it in the build with a pinned checksum and turn install scripts off | 3 |
| H16 | A HEIC image made of tiles can pass the pixel limit as one tile | Needs a real sample to confirm; only the owner can upload | 3 |

### 3.7 Repository and deploys

- **One private GitHub repository** holds everything. Hostinger is connected to it and **deploys on every push to `main`**.
- **No other deploy path.** No Hostinger plugin or API, no file uploads to the server, no edits over SSH. A change that is not in the repository is not deployed.
- **What Hostinger builds** is whatever the root `package.json` builds into `dist/server.js`:
  - today, the hosting test app in `spike/`;
  - from Phase 3, the Cloudy app in `app/`.

  The Hostinger settings (Hono, Node 22, entry file `dist/server.js`) therefore never change.
- **Layout:**

  | Path | What |
  |---|---|
  | `package.json`, `build.mjs` | The build Hostinger runs |
  | `spike/` | Phase 0 hosting test app |
  | `app/` | The Cloudy app: `apps/server`, `apps/web`, `packages/shared`, in-app guides. Runs locally on Postgres until Phase 2 |
  | `docs/` | This plan, hosting facts, specs, decision records |
  | `tools/clean-room/` | The clean-room identifier check |
  | `CLAUDE.md`, `.claude/` | Rules for AI sessions working in this repository |

- **Secrets never enter the repository.** They live in hPanel environment variables and in local `.env` files that Git ignores.

### 3.8 Campaigns

Built 2026-11-12; the rules are in [spec/campaigns.md](spec/campaigns.md).

- The **Launch** panel of Compose has a **Campaign** selector. "None" is the default. **Manage** adds and removes names.
- A campaign is a label only. It is never sent to a platform and never changes what is published or when.
- The label shows in the Deliveries list and can be changed on a delivery's page at any time, even after publishing.
- Removing a campaign keeps the label on posts that already carry it.
- Every piece and delivery in the API carries `campaign: { id, name, removed }` or `null`. Your AI reads it with an API key ([ADR 0011](adr/0011-api-keys.md)).
- **The Campaigns section** (2026-11-25, [ADR 0012](adr/0012-campaigns-section-and-pc-runs.md)): each campaign's posting rules, channels and an Active switch, for the owner and the users the owner switches **Campaign tools** on for (Users → Access). The PC's programs read them before handing clips off. Still labels for the engine: Active = No stops the PC's hand-offs and runs, never posts already scheduled. Starting PC runs from Cloudy comes later (ADR 0012 §4).
- **Content Rewards submissions** (2026-11-26, [ADR 0013](adr/0013-content-rewards-submissions-in-cloudy.md), proposed): with **Submit automatically** on for a campaign, Cloudy submits each of its live posts to the campaign's Content Rewards page within the site's 30 minutes, from a cron job with a Chrome of its own, and checks it shows on the Submissions page. Outside the engine: it never changes what is published or when.

---

## 4. Google: ending the 7-day reconnect

**Today (5 minutes, no code).** In Google Cloud Console → Google Auth Platform → Audience, change the publishing status from **Testing** to **In production**. Refresh tokens from apps in Testing status expire after 7 days. In production they don't, even without verification. Reconnect YouTube once afterwards.

**What stays the same without verification.** When you connect a channel, Google shows a "Google hasn't verified this app" screen (Advanced → continue). It appears only at connect time, only to you. Unverified apps are capped at 100 users, which a single owner never reaches.

**When the app moves to `cloudy.vernatix.com`** (Phase 4): add `https://cloudy.vernatix.com/…/youtube/callback` (exact path set in Phase 3) as a redirect URI on the OAuth client, keep the local one for development, and reconnect each YouTube channel once.

**With invited users (ADR 0009)** the warning screen appears to every person who connects a YouTube channel, and Google allows an unverified app at most 100 users. Verification is then **recommended before you invite more than a handful of people**.

**Verification is otherwise optional** (Phase 6). It only removes the warning screen. It needs `vernatix.com` verified in Google Search Console, a public homepage and privacy policy on the domain, a logo, scope justifications for `youtube.upload` and `youtube.readonly`, and a demo video. Skip it unless the warning bothers you.

**YouTube quota** is all yours. The CloudClipp research notes 100 uploads per day per project (since 2026-06-01) plus 10,000 units for everything else, and that uploads from unverified projects are no longer forced private (since 2026-11-02). **Confirm both with a real upload in Phase 3.**

## 5. Instagram: several accounts

Changed on 2026-11-14 by [ADR 0006](adr/0006-instagram-unified-login.md): Meta's dashboard now offers only **Unified login** for new setups, so Cloudy uses the Instagram API with Unified login. The rules are in [spec/platforms/instagram.md](spec/platforms/instagram.md) (v2).

- Your Meta app is owned by your own **business portfolio** (Unified login requires one) and stays in **Development mode**. Add each of your Instagram professional accounts as an **Instagram Tester**, and accept each invite on instagram.com.
- **Today** each account is connected by pasting a token generated under **API setup with Unified login → Generate access tokens**. Its lifetime is set in your login configuration; pick the longest offered. Cloudy warns before it ends and asks for a new one; it does not renew it automatically yet.
- **Phase 4** replaces the paste with **Facebook Login for Business** (the sign-in that Unified login is built on). Connecting a second or third account is then one click each.
- No App Review or Business Verification is needed, because every account has a role on your own app.

## 5a. LinkedIn: your personal profile

Built 2026-11-12. The rules, taken from LinkedIn's own documentation, are in [spec/platforms/linkedin.md](spec/platforms/linkedin.md); the setup steps are in `app/docs/guides/connect-linkedin.md`.

- **What it posts:** text, one image, 2 to 20 images, or one video, to your **personal profile**. Company pages are not possible: LinkedIn only opens that access to a registered organisation.
- **Your own LinkedIn app** with two self-serve products, "Share on LinkedIn" and "Sign In with LinkedIn using OpenID Connect". No review by LinkedIn.
- **Reconnect every 60 days.** LinkedIn gives apps like this no automatic renewal. The channel card counts down and warns two weeks ahead, and a post due after the expiry is flagged before it is due.
- **No read-back.** LinkedIn does not let these apps read your posts, and has no way to make a repeat request safe. So if a post's result is ever unclear, Cloudy does not send again: it asks you to look at your profile and say whether the post is there.
- **It needs `https`.** LinkedIn's rules say the redirect address must be `https`, so connecting is expected to work on `cloudy.vernatix.com` and may not work from `localhost`.
- **Not yet tried against the real LinkedIn.** The connector is tested against a stand-in built from LinkedIn's documentation. Seven points in the spec (§10) are to be confirmed with your first real connection and post in Phase 4.

---

## 6. Roadmap

### Day 0: quick win
- [ ] Move the Google consent screen to **In production** (§4) and reconnect YouTube once.
- ✅ `cloudy.vernatix.com` exists as a Node.js website on the plan (it serves a placeholder until the repository is connected).

### Phase 0, days 1–2: hosting spike
- ✅ **Built 2026-11-12:** the test app in `spike/` (a Hono app, two cron scripts and a probe that runs from a PC). Steps are in [`spike/README.md`](../spike/README.md).
- Put this repository on GitHub, connect the site to it, and answer all 10 unknowns in §2.
- Write the answers to [`docs/hosting-facts.md`](hosting-facts.md) with dates.
- **Exit:** the gate in §2 passes, or you have chosen the fallback.

### Phase 1: project setup (done 2026-11-12, except the rename)
- ✅ The CloudClipp code (our own code) copied into `app/` as the baseline, with its specs, guides and the clean-room check.
- ✅ **Campaigns** built on top: database, API, the Launch panel selector, the Deliveries screens, tests (§3.8).
- ✅ **LinkedIn** added: platform spec, connector, sign-in, screens, setup guide, tests (§5a).
- ✅ Clean-room rules for this repository: `CLAUDE.md`, the `.claude/settings.json` deny rule, `tools/clean-room`.
- ✅ Decision records 0001 to 0004 in `docs/adr/`.
- ✅ Type check, the full test suite, the chaos suite, the clean-room check and the web build pass (still on Postgres).
- [ ] Rename packages to `@cloudy/*` and the product to Cloudy; drop `embedded-postgres` with the port.
- [ ] Add the "Cloudy on Hostinger" section to the engine spec (written or approved by you).

### Phase 2, weeks 1–2: MariaDB port
- Rewrite the migrations for MariaDB, mapping each type and index as in §3.2, including the ledger generated columns.
- Switch Kysely to the MySQL dialect, and fix the `returning`, `ON CONFLICT`, JSON and raw-`sql` call sites.
- Add the `engine_job` table and `GET_LOCK` single-flight.
- Set up Better Auth on MySQL, a portable MariaDB for dev and tests, and the migrate command under `GET_LOCK`.
- **Exit:**
  - [ ] every existing engine, connector, media and API test passes on MariaDB;
  - [ ] the chaos suite (1,000 Sandbox posts with kills and faults) shows **0 duplicates, 0 lost**;
  - [ ] the ledger concurrency test shows exactly one request per part;
  - [ ] the campaign tests pass unchanged.

### Phase 3, weeks 2–3: Hostinger runtime
- Bundle with esbuild into `dist/server.js`, `dist/engine-tick.js`, `dist/media-lane.js` and `dist/daily.js` (fewer inodes, fast builds).
- Merge everything onto one port (signed media at `/m/:token`).
- Add the **tick loop** (lock, about 55 s, sleep-until-due) and the **media lane** (resumable, 25-minute budget).
- Add chunked resumable uploads and `DATA_DIR` outside `hbuilds/`.
- Health and observability: `/healthz` based on the last tick, the dead-man ping, file logs.
- Add **new chaos kill points**: two ticks overlapping, a tick killed at 55 s mid-commit, the media lane killed at 30 minutes mid-upload, and a redeploy during a tick.
- Switch the root build from the hosting test to the app, add the setup key for claiming the install (§3.5), set up the cron jobs in hPanel and run migrations over SSH.
- **Exit:**
  - [ ] Sandbox, YouTube, Instagram and LinkedIn posts publish from `cloudy.vernatix.com` for 7 days with 0 duplicates;
  - [ ] text and image posts publish ≤ 10 s after due;
  - [ ] a 1 GB YouTube upload survives a forced kill and resumes;
  - [ ] the dead-man switch alerts when cron is disabled.

### Phase 4, weeks 3–4: move in
- Create the owner account on the hosted app with the setup key, and turn on two-factor sign-in.
- Enter your Google and Meta app credentials, add the new redirect URI in Google, and **connect every YouTube channel and Instagram account** (§4, §5).
- Create your LinkedIn app, **connect your LinkedIn profile**, and confirm the seven open points of the LinkedIn spec (§10 there) with the first real post (§5a).
- **Facebook Login for Business** (Unified login) in place of the pasted Instagram token (ADR 0006).
- SMTP email alerts and the daily digest.
- **API keys for your own programs and AI** ([ADR 0011](adr/0011-api-keys.md), built 2026-11-20): each user makes keys on Settings → API keys with the scopes `read`, `media`, `drafts` and `schedule` (and `campaigns` since 2026-11-26, ADR 0012). A key reads deliveries with their campaign, state, due time and permalink, and, with the scopes for it, uploads media and creates, schedules and cancels posts through the same routes as the app. `clientRef` makes a repeated request give back the first post instead of a second one. The upload automation plan (`docs/upload-automation-plan.md`) builds on it.
- **Ops runbook:**
  - Hostinger's own backups, plus a nightly `mysqldump` and media backup copied off the server weekly, with the KEK kept separately;
  - a **restore drill** on a second Hostinger site.
- **Exit:**
  - [ ] a week of your real posts published from `cloudy.vernatix.com` with 0 duplicates and nothing silent;
  - [ ] your AI reads a delivery's campaign through the key.

### Phase 4b, after moving in: invited users (ADR 0009)
- A database rule that accepts a new user only as the first account or with an open invite, plus the invite, disabled-user and storage-cap records.
- Invite sign-up (`/join#…`), sign-in refused for disabled users, and the owner-only Users page: invite, revoke, disable, enable, delete, storage cap, reset link.
- Your platform apps shared by every workspace; Settings → Platform apps for you only.
- Tests: invites (including two sign-ups racing on one invite), owner-only routes, shared apps, disabled users, delete. The existing workspace check and isolation tests stay green.
- **Before the first invite:** two-factor sign-in on your account (H3). Before more than a handful of people: Google verification (§4).
- **Exit:**
  - [ ] an invited test account signs up, connects a Sandbox and a YouTube channel through your apps, and publishes;
  - [ ] it sees nothing of yours, and you see nothing of its posts;
  - [ ] disabling it signs it out at once; deleting it leaves your data untouched.

### Phase 5, weeks 2–4 (in parallel): Cloudy design
- A new visual identity (name, logo, palette, type, motion) on the existing component library.
- A redesigned app shell, dashboard, composer and calendar, and a responsive, installable PWA for phones.
- Write `docs/spec/ui.md` for Cloudy first, then build from it.
- **Exit:** keyboard-only compose and schedule work, and axe reports 0 critical issues.

### Phase 6, later and optional: extras
- Google verification, with a public homepage and privacy policy (§4).
- More platforms. Bluesky, Mastodon, Telegram and Discord need no review. TikTok needs an audit before posts can be public.
- A campaign filter and per-campaign totals on the Deliveries screen.

---

## 7. What carries over, what changes, what is new

| Area | CloudClipp M1 | Cloudy |
|---|---|---|
| Engine logic (states, transition table, commit, reconcile, verify, prechecks, rate buckets, refresh) | ✓ | **Carries over**; only its database calls change |
| Dispatcher, sweeper, queues | pg-boss, LISTEN, always-on loop | **Rewritten** as cron workers plus the `engine_job` table |
| Connectors (YouTube, Instagram, Sandbox), HTTP client, error tables | ✓ | **Carry over**; Instagram gains OAuth; **LinkedIn added** (§5a) |
| `packages/shared` (states, schemas, platform rules, caption counting) | ✓ | **Carries over** |
| Vault (envelope encryption) | ✓ | **Carries over**; the KEK comes from hPanel env vars |
| Database, migrations, RLS, roles | Postgres 18 | **Rewritten** for MariaDB; one workspace, so no RLS needed |
| Auth | Better Auth, single owner | Better Auth on MySQL: the owner (setup key) and **invited users** (ADR 0009), plus two-factor sign-in |
| Media | Upload, ffprobe, ffmpeg fixes, separate media port | **Chunked uploads**, one port, check-only unless FFmpeg works |
| Web app | React SPA | **Carries over, then redesigned** (Phase 6) |
| Campaign labels | none | **New, built** (§3.8) |
| Public site and legal pages | none | Only if you choose Google verification (Phase 6) |
| Tests (unit, engine, chaos, contract kit) | ✓ | **Carry over**, plus cron kill points and the campaign tests |

---

## 8. Do not build (for now)

- Open sign-up, teams or shared workspaces, roles beyond owner and user (Campaign tools is a switch for one section, not a role: ADR 0012), the owner viewing other users' posts, and per-user YouTube upload shares. Invited users, the Users page and storage caps **are** in scope (ADR 0009). So is one kind of visitor without an account: a **temporary guest** (ADR 0023), who lasts 24 hours, posts only to the Sandbox and is then deleted. Nothing else may let a stranger in.
- Billing, plans or payments.
- Agency features: clients, approvals, reports.
- Analytics or AI features inside Cloudy. Your own AI and programs work with Cloudy from outside, through API keys ([ADR 0011](adr/0011-api-keys.md)). Runs started from the Campaigns page (ADR 0012 §4, later) keep to this: Cloudy only stores the request and shows the result; the AI and the video work run on the user's PC. Content Rewards submissions ([ADR 0013](adr/0013-content-rewards-submissions-in-cloudy.md)) run inside Cloudy, from their own cron job with a Chrome of their own, in fixed steps and **without AI**; Cloudy never holds the user's Content Rewards password.
- Posting adapters.
- Platforms beyond YouTube, Instagram, LinkedIn, Facebook Pages ([ADR 0015](adr/0015-facebook-pages.md)) and Sandbox, until Phase 6. Facebook personal profiles (Meta's API posts only as a Page).
- LinkedIn company pages (LinkedIn does not grant that access to individuals).
- A second stateful service, Docker, or anything that needs an always-on process. Hostinger won't keep it alive.
- Blind retries of POST/PUT.
- Any deploy path other than a push to GitHub.
- Anything that lets a campaign change what is published.
- In-browser video editing or transcoding.

## 9. Risks

| Risk | Likelihood / impact | Mitigation |
|---|---|---|
| Cron can't run every minute, or Hostinger delays it | Medium / high | Phase 0 gate; fallback to an external pinger hitting `/internal/tick`, or a Hostinger VPS; YouTube native scheduling keeps video on time regardless |
| The MariaDB port introduces a concurrency bug | Medium / high | Generated-column unique indexes enforce the ledger in the database; the chaos suite and ledger race test gate the merge; a human reviews engine changes line by line |
| Someone else claims the public install before you sign up | Low / high | One-time setup key from hPanel; after the owner exists, only an invite opens sign-up |
| One user reaches another user's posts, channels or tokens (ADR 0009) | Low / high | Every statement names its workspace, checked under the whole test suite; isolation tests per route; owner-only routes answer "not found" to everyone else |
| Strangers misuse the guest demo (ADR 0023) | Medium / medium | Off by default; a fixed list of allowed endpoints; 50 demos at once, 10 new ones a minute, 20 text posts each; the Sandbox only; deleted after 24 hours; one setting switches it off |
| Invited users use up the shared YouTube allowance or the database cap | Medium / medium | Invite only people you know; storage cap per user; the Users page shows each user's storage; per-user upload shares stay out of scope |
| The public sign-in page is attacked | Medium / medium | Rate limits, two-factor sign-in, a strong password, no other accounts to target |
| Shared plan resources (other sites, 120 processes, 3 GB) | Medium / medium | One media job at a time; no FFmpeg by default; heap caps; process count shown on the dashboard |
| Instagram can't fetch large videos within 120 s | Medium / medium | Phase 0 test; resumable upload instead of URL pull |
| LinkedIn behaves differently from its documentation (author id, uploads, limits) | Medium / medium | The open points are listed in the LinkedIn spec §10 and checked with the first real post; an unclear result is never re-sent; errors LinkedIn returns are shown as they are |
| A secret is committed to GitHub | Low / high | `.env` files are ignored by Git; secrets live in hPanel; the repository is private |
| Losing the KEK or the data folder | Low / high | Offline KEK copy, nightly off-server backups, restore drill |
| Clean-room contamination | Low / high | Same CLAUDE.md rules, deny rule and identifier check in the new repo |

## 10. Decisions

1. **D1 Database.** ✅ **Decided 2026-11-12: MariaDB on Hostinger** ([ADR 0003](adr/0003-mariadb-instead-of-postgres.md)).
   - Everything stays on the plan you already pay for, it is local and fast, and Hostinger backs it up.
   - The cost is about 1–2 weeks porting the data layer.
   - Rejected: Supabase Postgres, which would add a second vendor, internet latency on every query, and free-tier limits.
2. **D2 Repository and deploys.** ✅ **Decided 2026-11-12: one private GitHub repository, deployed by Hostinger on push** (§3.7). The Hostinger plugin is not used.
3. **D3 Who uses it.** **Changed 2026-11-15 (proposed): the owner and the people the owner invites** ([ADR 0009](adr/0009-invited-users.md)), each with their own workspace, connecting through the owner's platform apps. It replaces "a single owner with many channels" ([ADR 0004](adr/0004-single-owner.md), 2026-11-12).
4. **D4 Video.** Open until Phase 0. *Recommended:* **check only**, unless the hosting test shows FFmpeg runs safely within the shared plan's limits.

---

## Sources (Hostinger, read 2026-11-12)

- [Node.js overview](https://docs.hostinger.com/node.js/overview)
- [Creating a Node.js app](https://docs.hostinger.com/node.js/creating-an-app)
- [Build settings](https://docs.hostinger.com/node.js/build-settings.md)
- [Environment variables](https://docs.hostinger.com/node.js/environment-variables.md)
- [File structure](https://docs.hostinger.com/node.js/file-structure.md)
- [Runtime logs](https://docs.hostinger.com/node.js/runtime-logs.md)
- [Node.js limits for Web and Cloud plans](https://www.hostinger.com/support/hostinger-node-js-limits-for-web-and-cloud-plans/)
- [How to run cron jobs for Node.js websites](https://www.hostinger.com/support/how-to-run-cron-jobs-for-node-js-websites-at-hostinger/)
- [Cron jobs](https://docs.hostinger.com/websites/cron-jobs.md)
- [How many cron jobs can you set up](https://www.hostinger.com/support/1583765-how-many-cron-jobs-can-you-set-up-in-hostinger/)
- [Databases](https://docs.hostinger.com/websites/databases.md)
- [Is PostgreSQL supported at Hostinger?](https://www.hostinger.com/support/1583659-is-postgresql-supported-at-hostinger/)
- [What ports are open at Hostinger?](https://support.hostinger.com/en/articles/1583736-what-ports-are-open-at-hostinger)
- [Parameters and limits of hosting plans](https://www.hostinger.com/support/6976044-parameters-and-limits-of-hosting-plans-in-hostinger/)
