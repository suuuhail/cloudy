# Milestone M1 ("first run"): build specification

*Status: v1, 2026-11-11. Scope decided in [ADR 0003](../adr/0003-first-run-scope.md). Read this together with:*
- *[engine.md](engine.md): publishing behaviour, the source of truth;*
- *[connectors.md](connectors.md): the connector contract;*
- *[platforms/instagram.md](platforms/instagram.md) and [platforms/youtube.md](platforms/youtube.md): platform rules;*
- *[ui.md](ui.md): screens and visual direction.*

*Clean room: build only from these docs, official platform documentation and library documentation (see `CLAUDE.md`).*

---

## 1. Goal

A single owner runs CloudClipp on their Windows PC and can:

1. sign up (first user only) and land in their workspace;
2. connect an **Instagram** professional account by pasting a token, a **YouTube** channel through OAuth with their own Google client, and a **Sandbox** channel;
3. upload an image or video, write one caption, customise per channel, see pre-flight results per channel, and schedule for a time or post now;
4. watch each delivery move through its states on a calendar, in a list, and in a per-delivery timeline;
5. trust the engine: no duplicates, nothing silent, missed posts never fire late. This is proven by automated tests, including a chaos test against the Sandbox platform.

## 2. Scope

**In M1**
- Engine per `engine.md`, including states, transitions, dispatcher, attempt ledger and invariants I1–I11, sweeper, reconcile, lateness/missed handling, pre-due checks, native scheduling (YouTube), rate buckets, retries, credential refresh, events and in-app notifications. Exclusions are listed under "Not in M1".
- Connectors: `instagram` (single image, carousel of images/videos, Reel), `youtube` (video upload with title, description, tags, category, privacy, made-for-kids, publish mode), `sandbox` (configurable fake platform).
- Media: upload, store on local disk, probe (ffprobe, sharp), validate rules per channel, auto-fix the common cases (§10), signed public URLs.
- UI per `ui.md`: auth, dashboard, composer, calendar (week and month) and list, delivery detail and timeline, channels and connect wizards, settings.
- Single workspace per install. Signup works only when no user exists.

**Not in M1** (later milestones): approvals and review links, recurrence/series, thread replies and first comments in the UI (the engine still supports multi-part deliveries and is tested with Sandbox), other platforms, webhooks/email, hosted billing, managed apps and adapter routes, AI features, analytics snapshots, CSV import, Docker packaging, teams/roles beyond owner.

## 3. Repository layout and tooling

npm workspaces (Node ≥ 22.12; the dev machine has Node 26). TypeScript `strict` everywhere. ESM.

```
package.json                 workspaces: apps/*, packages/*; scripts below
tsconfig.base.json
.env.example                 generated or kept in sync with apps/server/src/config/schema.ts
apps/server/
  src/
    main.ts                  boots config → db → migrations check → queues → engine loops → HTTP
    config/                  zod env schema, loader (fail fast with a readable message)
    db/                      Kysely instance, pool, withWorkspace(), migrations/*.sql, migrate.ts, generated DB types
    vault/                   envelope encryption (AES-256-GCM), key id, rotate helper
    auth/                    Better Auth setup, session middleware, first-user signup rule
    api/                     Hono app, error handler (problem+json), routes/*.ts
    engine/                  states guard, dispatcher, prepare, commit, reconcile, verify, sweeper, prechecks, rate buckets, refresh, lateness
    connectors/              sdk.ts (types), http.ts (client), registry.ts, instagram/, youtube/, sandbox/
    media/                   storage (local disk), probe, rules, fixes (sharp/ffmpeg), signed URLs
    events/                  outbox writer, notification projector
    cli/                     doctor.ts, migrate.ts, setup.ts (writes .env with generated secrets)
  test/                      helpers (temp database per run), unit, integration, chaos
apps/web/
  src/                       React 19 SPA (Vite), routes/, features/, components/ui/ (glass kit), lib/api.ts
packages/shared/
  src/                       delivery states + transition table, API request/response zod schemas,
                             per-platform settings schemas, platform limits and media rules (data),
                             caption counting helpers. Used by server and web.
scripts/                     dev-db.ts (embedded Postgres start/stop/status)
```

**Libraries** (latest stable compatible; record exact versions in package.json):
- Server: hono + @hono/node-server, zod 4, kysely + pg, pg-boss 12, better-auth, sharp, embedded-postgres (dev DB), tsx (dev), vitest.
- Web: react 19, vite, @tanstack/react-router, @tanstack/react-query, tailwindcss 4, motion, lucide-react, @fontsource-variable/* fonts, date-fns + date-fns-tz.

**Root scripts:**

| Script | Does |
|---|---|
| `setup` | Creates `.env` with generated `CLOUDCLIPP_KEK` and `AUTH_SECRET` if missing |
| `db:start` / `db:stop` / `db:status` | Embedded Postgres at `127.0.0.1:54329`, data in `.data/pg`. Start is idempotent: if our server already answers on the port, it does nothing |
| `migrate` | Applies pending SQL migrations under an advisory lock |
| `dev` | Server (tsx watch, API on 8787, media listener on 8788) plus web (Vite, port 5173, `/api` proxied to 8787) |
| `build` / `start` | Builds web into `apps/web/dist`; the server serves it at `/` |
| `typecheck` / `test` / `test:chaos` | Quality gates (§13) |
| `doctor` | Environment checks (§12) |
| `clean-room` | Runs `tools/clean-room/check.sh` |

## 4. Configuration (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | `postgres://cloudclipp_owner:cloudclipp@127.0.0.1:54329/cloudclipp` | Owner role, used for migrations |
| `APP_DATABASE_URL` | `postgres://cloudclipp_app:cloudclipp@127.0.0.1:54329/cloudclipp` | Runtime role: no superuser, subject to RLS |
| `WORKER_DATABASE_URL` | `postgres://cloudclipp_worker:cloudclipp@127.0.0.1:54329/cloudclipp` | Engine role: BYPASSRLS, used by dispatcher, jobs and sweeper |
| `PORT` | `8787` | Server port |
| `APP_URL` | `http://localhost:5173` | URL the owner opens; used for OAuth redirects and links. Use `http://localhost:8787` when running `build`/`start` |
| `MEDIA_PORT` | `8788` | A **separate listener that serves only** `GET`/`HEAD /m/:token` (signed media). This is the only port a tunnel should expose; the app and API on `PORT` stay private |
| `MEDIA_PUBLIC_URL` | (empty) | Public **https** base that reaches the media listener (`MEDIA_PORT`), e.g. a Cloudflare quick tunnel to `http://localhost:8788`. Required for Instagram |
| `CLOUDCLIPP_KEK` | generated | Base64 32-byte key-encryption key. Back it up separately; losing it forces every channel to reconnect |
| `AUTH_SECRET` | generated | Better Auth secret |
| `DATA_DIR` | `./.data` | Media files (`media/`), renditions, Postgres data (`pg/`) |
| `FFMPEG_PATH`, `FFPROBE_PATH` | found on PATH | Media tools |
| `INSTAGRAM_GRAPH_VERSION` | `v25.0` | Pinned Instagram Graph API version |
| `ENABLE_SANDBOX` | `true` on your own machine, `false` on a public host | Show the Sandbox connector. Works on Hostinger since [ADR 0023](../adr/0023-temporary-guests.md); there, set it for the website **and** the publisher |
| `ENABLE_GUEST_LOGIN` | `false` | Offer "Try it as a guest" on the sign-in page ([ADR 0023](../adr/0023-temporary-guests.md)). Needs `ENABLE_SANDBOX`; without it, guest login counts as off |
| `LOG_LEVEL` | `info` | pino level |

Config is validated at boot with zod. On failure, print every problem at once and exit with code 1.

## 5. Database roles and migrations

- Migrations are plain `.sql` files in `apps/server/src/db/migrations/NNNN_name.sql`, applied in order inside a transaction, recorded in `schema_migrations`, and serialised with `pg_advisory_lock`. Nothing is applied automatically at boot; boot refuses to start if migrations are pending and says which command to run.
- Migration 0001 creates:
  - roles `cloudclipp_app` (login, no BYPASSRLS) and `cloudclipp_worker` (login, BYPASSRLS), with the passwords above (dev only);
  - grants;
  - the extension `pgcrypto` (only for `gen_random_uuid()`, never for encryption).
- pg-boss creates its own schema (`pgboss`), owned by the worker role.
- Kysely DB types are generated or handwritten in `db/types.ts` and kept in sync with migrations.

## 6. Data model (M1)

Every tenant table has `workspace_id uuid not null`, RLS enabled, and a policy `workspace_id = current_setting('app.workspace_id')::uuid`. `withWorkspace(id, fn)` runs `fn` in a transaction after `select set_config('app.workspace_id', id, true)`. Foreign keys between tenant tables are composite `(workspace_id, id)`. All ids are uuid v4 unless noted; all times are `timestamptz`.

| Table | Key columns (beyond `id`, `workspace_id`, `created_at`, `updated_at`) |
|---|---|
| Better Auth tables (`user`, `session`, `account`, `verification`) | As generated by Better Auth, in their own SQL migration. Not tenant-scoped. |
| `workspace` | `name`, `timezone` (IANA, default from browser at signup), `max_lateness_minutes` (60) — no `workspace_id`; RLS by membership |
| `member` | `user_id` → user, `role` (`owner` only in M1); unique (`workspace_id`, `user_id`) |
| `app_credential` | `platform`, `mode` (`byo`), `client_id`, `secret_credential_id` → credential, `label`; unique (`workspace_id`, `platform`) in M1 |
| `credential` | `owner_kind` (`channel`/`app`), `owner_id`, `kind` (`oauth`, `token`, `client_secret`), `ciphertext` bytea, `nonce` bytea, `wrapped_dek` bytea, `dek_nonce` bytea, `key_id`, `expires_at`, `refresh_after`, `version` int, `last_refresh_error` text |
| `channel` | `connector_id` (`instagram`/`youtube`/`sandbox`), `connector_version`, `external_id`, `display_name`, `handle`, `avatar_url`, `app_credential_id`, `credential_id`, `health` (`healthy`, `expiring`, `degraded`, `needs_reconnect`, `revoked`), `health_reason`, `capabilities` jsonb, `settings` jsonb, `deleted_at`; unique (`workspace_id`, `connector_id`, `external_id`) where `deleted_at is null` |
| `piece` | `title` (internal label), `base_doc` jsonb (editor JSON), `base_text` (plain text derived), `content_version` int, `author_id`, `source` (`web`/`api`/`sandbox_test`) |
| `variant` | `piece_id`, `channel_id`, `overrides` jsonb (text override etc.), `settings` jsonb, `settings_schema_version` int, `validation` jsonb; unique (`piece_id`, `channel_id`) |
| `delivery` | `piece_id`, `channel_id`, `occurrence_at`, `prepare_at`, `due_at`, `max_lateness_minutes`, `state`, `state_reason`, `retry_at`, `platform_scheduled` bool, `verification` (`pending`/`verified`/`vanished`/`unverifiable`), `content_version`, `version` int (optimistic lock), `published_at`; indexes (`state`, `due_at`), (`state`, `prepare_at`), (`workspace_id`, `due_at`) |
| `delivery_state_change` | `delivery_id`, `from_state`, `to_state`, `reason`, `actor` (`user`/`engine`/`sweeper`), `at` |
| `part` | `delivery_id`, `seq`, `kind` (`root`/`reply`/`comment`), `delay_after_prev_seconds`, `prepared_ref` jsonb, `prepared_expires_at`, `platform_id`, `permalink`, `accepted_at`, `state` (`pending`, `live`, `failed`, `skipped`); unique (`delivery_id`, `seq`) |
| `attempt` | `part_id`, `attempt_no`, `idem_key`, `outcome` (`dispatching`, `not_sent`, `rejected`, `accepted`, `unknown`, `reconciled_found`, `reconciled_absent`), `error_kind`, `platform_code`, `message`, `response_excerpt` (redacted, ≤ 2 KB), `dispatched_at`, `deadline_at`, `resolved_at`, `platform_id`, `permalink`; **partial unique index** on `part_id` where `outcome in ('dispatching','unknown')`; **partial unique index** on `part_id` where `outcome in ('accepted','reconciled_found')`; unique (`part_id`, `attempt_no`) |
| `rate_bucket` | `scope_key` (unique), `capacity`, `tokens` numeric, `refill_per_second` numeric, `window_kind` (`bucket`/`rolling`/`calendar`), `window_seconds`, `window_start`, `used`, `blocked_until` — engine-owned, not tenant-scoped |
| `asset` | `storage_key`, `original_name`, `mime`, `bytes`, `sha256`, `kind` (`image`/`video`), `probe` jsonb, `status` (`uploading`/`ready`/`failed`); unique (`workspace_id`, `sha256`) |
| `rendition` | `asset_id`, `profile` (e.g. `ig_image_jpeg`, `ig_reel_h264`), `storage_key`, `probe` jsonb, `status` |
| `piece_asset` | `piece_id`, `asset_id`, `position`, `alt_text`, `cover_ms` |
| `part_asset` | `part_id`, `asset_id`, `rendition_id` (nullable), `position` |
| `event` | `type`, `subject_kind`, `subject_id`, `payload` jsonb, `created_at` (outbox, append-only) |
| `notification` | `event_id`, `user_id`, `title`, `body`, `level` (`info`/`warning`/`error`/`success`), `read_at` |
| `guest` ([ADR 0023](../adr/0023-temporary-guests.md)) | `email` (the guest user's made-up address, primary key), `created_at`, `expires_at`. Not tenant-scoped. A guest user (`user.isAnonymous`) without an unexpired row here has no access, and the database refuses to create one |
| `sandbox_post` (ADR 0023) | What the pretend platform holds: `channel_id`, `request_key` (the idempotency or record key; unique per channel), `part_key`, `post_key` (the delivery), `kind`, `parent_id`, `body`, `media_count`, `visible_at`, `published_at` (null: a prepared container), `removed_at` |
| `sandbox_part` (ADR 0023) | One row per channel and `part_key`: how many publish requests, checks after a lost reply and "wait" answers there were |

Deleting an asset is refused while any non-terminal delivery references it.

## 7. Server modules and ownership

- **config, db, vault, auth, api skeleton, shared package, connector SDK types and HTTP client, queues bootstrap.** The foundation, built first.
- **engine/.** Implements `engine.md`. Queues (pg-boss, retries disabled, `retryLimit: 0`): `cc.prepare`, `cc.commit`, `cc.reconcile`, `cc.verify`, `cc.refresh`, `cc.precheck`, `cc.outbox`. Group key = channel id for prepare and commit; per-workspace cap 4. Dispatcher tick 5 s plus `LISTEN cc_wake`. The sweeper runs every 30 s.
- **connectors/.** Contract in `connectors.md`. `instagram/`, `youtube/`, `sandbox/` (the Sandbox has an in-process fake platform with fault injection; see `connectors.md` §7).
- **media/.** §10.
- **events/.** The outbox writer is called inside state-change transactions. A projector job turns events into notifications for the owner.
- **api/routes.** §8.

## 8. HTTP API (JSON, under `/api`)

Errors use `application/problem+json`: `type`, `title`, `status`, `detail`, `errors[]` for field problems. Request and response bodies are validated with zod schemas from `packages/shared`.

**API keys** ([ADR 0011](../adr/0011-api-keys.md)). A program may send `Authorization: Bearer <key>` instead of the session cookie, never both. It then acts as the key's user in their own workspace, never as the owner, and is exempt from the Origin rules (§11). Each endpoint in `packages/shared/src/api/endpoints.ts` names the scope a key needs (`keyScope`: `read`, `media`, `drafts` or `schedule`); an endpoint without one refuses keys (403 `key_not_allowed`). Keys are managed with `GET /api/api-keys`, `POST /api/api-keys` (the key is in the answer, once) and `DELETE /api/api-keys/:id`, from the signed-in browser only.

**Guests** ([ADR 0023](../adr/0023-temporary-guests.md)). An endpoint a guest may use is marked `guest: true` in the same file; every other one refuses a guest (403 `guest_not_allowed`), including any added later. A guest whose demo has ended gets 401 `guest_demo_ended` everywhere. Limits answer 409 `guest_post_limit`, 422 `guest_text_limit`, `guest_text_invalid`, `guest_time_limit` or `guest_text_only`, and 429 `rate_limited` (60 changes a minute).

| Method & path | Purpose |
|---|---|
| `POST /api/auth/*` | Better Auth (sign up, sign in, sign out, session) |
| `POST /api/auth/sign-in/anonymous` | Start a guest demo (ADR 0023). 404 while guest login is off or there is no owner; 409 `already_signed_in`; 503 `guest_demo_full` or `guest_unavailable`; 429 `guest_demo_busy` |
| `GET /api/install` | For the sign-in page: `hasOwner`, `sandboxEnabled`, `setupKeyRequired`, `guestLogin` |
| `GET /api/me` | User, workspace, timezone, and for a guest `isGuest` and `guestEndsAt` |
| `PATCH /api/workspace` | Update name, timezone, max lateness |
| `GET /api/app-credentials` · `PUT /api/app-credentials/:platform` · `DELETE …` | Owner's own platform app (YouTube client id/secret). Never returns the secret, only `hasSecret` |
| `GET /api/connectors` | Manifests (capabilities, limits, settings JSON Schemas, connect kind, setup status) |
| `GET /api/channels` · `DELETE /api/channels/:id` | List with health, token expiry and quota usage; soft delete (refused while deliveries are in flight) |
| `POST /api/connect/instagram/token` | Body `{ accessToken }`. Validate against the API, then create or update the channel (§9) |
| `GET /api/connect/youtube/start` | Redirect to Google consent (state + PKCE stored server-side, bound to the session) |
| `GET /api/connect/youtube/callback` | Exchange the code, read the channel, create or update it, then redirect to `APP_URL/channels?connected=…` |
| `POST /api/connect/sandbox` | Create a Sandbox channel with a chosen behaviour profile |
| `POST /api/channels/:id/refresh` · `POST /api/channels/:id/check` | Force a token refresh / run the health and quota check |
| `POST /api/media` (multipart, streaming) · `GET /api/media/:id` · `DELETE /api/media/:id` | Upload (size caps: image 30 MB, video 2 GB), probe, return the asset with a validation matrix per connected channel |
| `POST /api/media/:id/fix` | Body `{ channelIds }`: produce renditions for fixable problems |
| `GET /m/:token` (on `MEDIA_PORT` only) | Signed, expiring public media URL (HMAC with a key derived from the KEK; supports Range and HEAD). The media listener returns 404 for every other path |
| `GET /api/media/:id/content` | Authenticated media bytes for in-app previews (main port) |
| `POST /api/pieces` | Create a piece plus variants plus deliveries: `{ doc?, text, assets[], targets:[{channelId, overrides, settings}], schedule: { mode: 'now'|'at'|'draft', at? }, campaignId?, clientRef? }`. Runs server-side validation per target; returns per-target results. Without `doc` the server builds it from `text`. A `clientRef` already used in the workspace gives back that post (200, `x-cloudy-replayed: true`), or 409 `client_ref_conflict` when the body differs (ADR 0011) |
| `GET /api/pieces/:id` · `PATCH /api/pieces/:id` | Read/edit (enforces I7 and §13.1 of engine.md) |
| `DELETE /api/pieces/:id` | **Guests only** (404 for everyone else): delete the post, its history and its copy in the Sandbox (204). 409 `publishing_in_progress` while it is being prepared, sent or checked; 429 `rate_limited` while two other deletes are running (ADR 0023) |
| `GET /api/deliveries?from&to&state&channelId` | Calendar and list |
| `GET /api/deliveries/:id` | Detail: parts, attempts (redacted), state changes, validation, verification |
| `POST /api/deliveries/:id/actions` | `{ action: 'publish_now'|'reschedule'|'cancel'|'unschedule'|'resolve_live'|'resolve_not_posted'|'resume'|'skip_remaining', at?, permalink? }`; every action goes through the transition guard |
| `GET /api/notifications` · `POST /api/notifications/read` | In-app notifications |
| `GET /api/health` · `GET /api/healthz` | Liveness / deep health (engine.md §13.6) |
| `GET /api/doctor` | Same checks as the CLI, for the Settings page |

## 9. Connecting channels (M1 flows)

- **Instagram (manual token)**, per `platforms/instagram.md` §2:
  1. Validate by calling `/me` (fields: `user_id`, `username`, `account_type`, `profile_picture_url`).
  2. Reject accounts that aren't professional (`BUSINESS`/`MEDIA_CREATOR`).
  3. Store the token in the vault with `expires_at = now + 60 d` and `refresh_after = now + 24 h`, and set `external_id = user_id`.
  4. If the same `external_id` exists, update its credential (reconnect) and keep the channel id.
- **YouTube (OAuth with the owner's client)**, per `platforms/youtube.md` §2. It requires `app_credential` for `youtube`.
- **Sandbox:** no auth. The behaviour profile is set in `channel.settings` (`reliable`, `flaky`, `slow`, `rate_limited`, `chaos`), and the idempotency strategy is selectable for testing.

## 10. Media (M1)

- **Upload:** stream to `DATA_DIR/media/<sha256-prefix>/<sha256>`, computing sha256 while streaming. Dedupe by (`workspace_id`, `sha256`). Detect type from magic bytes (images: JPEG, PNG, WebP, HEIC; video: MP4/MOV/WebM).
- **Probe:**
  - Images: sharp metadata (format, width, height, orientation, size).
  - Video: `ffprobe -v error -print_format json -show_format -show_streams`. Store codec, profile, pix_fmt, color transfer (HDR if `smpte2084`/`arib-std-b67`), fps, width, height, rotation, duration, bitrates and audio codec/sample rate.
- **Rules:** per connector and post type, from `packages/shared` platform data. Each result is `{ status: 'pass'|'fixable'|'blocking', rule, message, fix? }`.
- **Fixes in M1:**
  - images → JPEG (sRGB, quality 90), downscaled to the platform's max dimension, with padding (white or blur) to reach an allowed aspect ratio when the user picks "fit";
  - video → H.264 High / yuv420p / AAC 48 kHz / faststart MP4, tone-mapped to SDR if HDR, fps capped at 60, scaled to fit max dimensions. If codecs already comply but the container needs changing, **remux only**.
- **Fix execution:** fixes run as `cc.media` jobs (concurrency 1). Each rendition is cached by (`asset_id`, profile).
- **Size and safety limits** (added 2026-11-12 after the security review):
  - an image may have at most **50 million pixels** (width × height). A bigger one is refused at upload with a plain message; every image decode passes the same cap, and one image conversion may run 60 s at most;
  - ffprobe and ffmpeg read the input as a **local file only** (`-protocol_whitelist file`), so a file that turns out to be a playlist cannot make them open other files or network addresses;
  - files the server creates (media, temporary files, logs) are readable by its own account only (`umask 077`).
- **Public URLs:** `GET /m/:token`, served **only by the separate media listener on `MEDIA_PORT`**. The token encodes `asset_id`/`rendition_id` plus expiry (24 h) plus HMAC. Instagram gets `MEDIA_PUBLIC_URL + /m/:token`. Never expose `PORT` through a tunnel. Prechecks verify the URL is reachable from the server through the public base (a HEAD request to the public URL) and block the delivery if not.

## 11. Auth and tenancy

- **Better Auth with email and password:**
  - sessions are server-side, httpOnly, SameSite=Lax;
  - signup is allowed only while the `user` table is empty, and that first user becomes owner of a new workspace;
  - later signups return 403 with "this install already has an owner".
- **Temporary guests** ([ADR 0023](../adr/0023-temporary-guests.md)), off by default. A guest has no email or password. Their end time is Cloudy's own (`guest.expires_at`, on the database's clock) and is checked on every request, whatever the session says. A guest never becomes the owner, never gets an API key, and is deleted by the publisher after the end time.
- **Request scoping:** every authenticated request resolves the owner's workspace, and route handlers run DB work through `withWorkspace`. Engine code runs on the worker role and always filters by ids it owns.
- **Mutating routes** check `Origin` against `APP_URL`.
- **No `/api` request may come from another website** (added 2026-11-12). A request a browser marks as `Sec-Fetch-Site: cross-site` or `same-site` is refused with 403, whatever its method. The exceptions are the platform's redirect back to `/api/connect/{id}/callback` and the two public health answers. A request without that header is judged by the Origin rule and the session alone.
- **Request size:** a body on a path that needs no session (sign-in, sign-up, health, install) is limited to 16 KB. Every other JSON body is limited to 1 MB, and that limit is applied only after the session check, so a stranger's body on those paths is refused unread. Both limits are counted while the body is read, so a body sent without a length cannot get around them. The upload route has its own streaming limits (§10).
- **The session token never reaches the page:** sign-up, sign-in and session answers are sent without it. The browser holds it only in the httpOnly cookie.
- **Answers:** every `/api` answer is `Cache-Control: no-store`. HSTS is sent when `APP_URL` is https. The build ships no source maps.
- **Open for the hosted launch** (owner decisions, see PLAN §3.6): the setup key, two-factor sign-in, a sign-in attempt limit that does not depend on the visitor's address, "sign out everywhere" and a shorter session life.

## 12. Logging, health and doctor

- pino JSON logs, with correlation ids (`delivery_id`, `attempt_id`, `job_id`). Redact `authorization`, `access_token`, `refresh_token`, `client_secret`, `code` and `token` fields wherever they appear. Also masked: the password inside a connection URL, the database URL settings, and a signed media link (`/m/…`), including in the access log.
- The public `/api/healthz` answer never carries the database driver's own error text or the media tools' version; those go to the log and the doctor.
- A **reason** stored on a delivery, in its history, on a channel or in an event is masked and cut to 1,000 characters where it is written. Reasons often carry a platform's own error text.
- Masking patterns must stay linear on any input, and a logged request path is cut at 512 characters: both the path and a platform's answer are text a stranger can choose.
- `npm run doctor` (and `GET /api/doctor`) checks:
  - Node version, DB reachable, migrations current, roles and RLS active;
  - KEK present, and warns that it must be backed up;
  - ffmpeg/ffprobe found, disk space in `DATA_DIR`;
  - `APP_URL` reachable;
  - `MEDIA_PUBLIC_URL` set, https, and reachable;
  - Instagram Graph version string format;
  - LinkedIn API version string format (a month, `YYYYMM`);
  - YouTube app credential present;
  - the Sandbox and guest login: when guest login is on, `ENABLE_SANDBOX` is on too; when the Sandbox is on, the publisher (cron) says it has it on as well; how many guest demos are in the database, and a warning when one that ended over an hour ago has not been deleted;
  - clock skew (compared with an HTTP `Date` header from googleapis.com).

## 13. Tests and quality gates

All of these must pass before M1 is done:

1. **`npm run typecheck`:** no errors.
2. **Unit tests:**
   - transition table property tests (engine.md §14.1);
   - caption counting;
   - media rules;
   - vault encrypt/decrypt and key-id handling;
   - error mapping tables for instagram and youtube (fixtures of real error JSON shapes from the official docs).
3. **Integration tests** (temp database per run on the dev Postgres server):
   - ledger concurrency (engine.md §14.2);
   - schedule → prepare → commit → published with Sandbox;
   - lateness → missed;
   - unknown → reconcile per strategy;
   - edit lock (I7);
   - RLS: the app role cannot read another workspace's rows.
4. **Connector contract tests** for instagram and youtube against recorded or mocked HTTP:
   - Instagram: container lifecycle, publish, reconcile when the container shows PUBLISHED, and when it is FINISHED-but-not-published.
   - YouTube: resumable upload including 308 resume, the status probe after an unknown outcome, and the publishAt path.
5. **`npm run test:chaos`:** 1,000 deliveries (env var `CHAOS_N` raises it) on Sandbox, with the kill-point and fault injection from engine.md §14.3, simulated in-process via injectable failure hooks at each kill point plus a restart of the engine loops. The fake platform must show **≤ 1 post per part**, and every delivery must end in a terminal or resting state with a typed reason.
6. **`npm run clean-room`:** passes.

## 14. Acceptance (demo script)

1. `npm install`, `npm run setup`, `npm run db:start`, `npm run migrate`, `npm run dev`, then open `http://localhost:5173`.
2. Sign up, connect a Sandbox channel, upload an image, schedule it 2 minutes ahead. It moves scheduled → preparing → ready → publishing → published, and the timeline shows the attempt.
3. Stop the server for 70 minutes with a post due inside that window (or simulate it with a test clock). On restart, the post shows **missed** and one notification appears; it is not published.
4. Connect Instagram (token) and YouTube (OAuth) following `docs/guides/`. Schedule an image to Instagram and a video to YouTube. Both publish, and the delivery detail shows the permalinks.
5. Upload an HEVC/HDR iPhone video. Pre-flight shows "fixable" for YouTube/Instagram where the rules require, and the fix produces a passing rendition.
