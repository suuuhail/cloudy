# ADR 0011: API keys for the user's own programs, and a guard against duplicate posts

- **Date:** 2026-11-20
- **Status:** Proposed. Drafted by an AI session after the owner approved part A of the upload automation plan on 2026-11-20; awaiting the owner's review.
- **Changes:** `docs/PLAN.md` (§0 timeline, §3.8, Phase 4, §8), `docs/spec/first-run.md` §8, `docs/hostinger-deploy.md` (a section for this release). Part A of `docs/upload-automation-plan.md`.

## Context

On 2026-11-12 the owner asked for Cloudy's API to accept **writes as well as reads**, "sort of like an MCP", so their own AI could work with Cloudy. On 2026-11-20 they asked for the clips they make in Claude Code to be uploaded and scheduled automatically. The plan for that (`docs/upload-automation-plan.md`) keeps the clock in Cloudy: a program on the PC hands each batch over hours or days ahead, and Cloudy's engine publishes it on time with the PC switched off.

What Cloudy has today:

- **Every API call needs a signed-in browser.** The session is a cookie, and every change must carry the app's own `Origin` (first-run.md §11). A program has no good way in.
- **The plan promised only a read-only key** for the owner's AI (Phase 4), and nothing of it was built.
- **Nothing stops a program from making the same post twice.** The engine guarantees each delivery is sent at most once, but if a program times out, retries `POST /api/pieces` and both requests arrive, Cloudy holds two posts and publishes both.
- **The parked clip-submissions change** (ADR 0010, never deployed) designed narrow "helper keys": hashed, shown once, revocable. Its code is not on GitHub and is not used here; its design is.

## Decision

### 1. Keys

1. **Every user makes their own keys** on Settings → API keys, with a name, the scopes, and an expiry (never, or 30, 90 or 365 days). At most **10 open keys** per user.
2. A key is shown **once**. Cloudy keeps only its SHA-256 hash and its first characters (`cloudy_ak_` plus four), to tell keys apart.
3. Revoking a key stops it at once. An expired key stops by itself. A key also stops while its user is disabled, and goes when the user is deleted.
4. **Only the signed-in browser manages keys.** A key cannot list, make or revoke keys.
5. The owner does not see other users' keys, as with their posts (ADR 0009).

### 2. What a key may do

A program sends the key as `Authorization: Bearer <key>`. It then acts as its user, **in that user's own workspace only**, and **never as the owner**.

| Scope | Allows |
|---|---|
| `read` | Who am I, connectors, channels, media details, campaigns, posts, deliveries (state, due time, live link), notifications, the Sandbox feed |
| `media` | Upload, delete and fix media |
| `drafts` | Create posts as drafts, edit posts that are still drafts, set campaign labels, create campaigns |
| `schedule` | Give a post a time (or post now), move it, unschedule and cancel it, and edit a post that is no longer a draft |
| `campaigns` | Save a campaign's details and set its Active switch, for a user with Campaign tools (added 2026-11-26, [ADR 0012](0012-campaigns-section-and-pc-runs.md) §3c, migration 0010). Removing a campaign still needs the app |
| `submissions` | Send the user's Content Rewards session (never read it back), list clip submissions and Try again, for a user with Campaign tools (proposed 2026-11-26, [ADR 0013](0013-content-rewards-submissions-in-cloudy.md) §10, in the same migration) |

- **Each endpoint names the scope it needs** in the shared endpoint table (`keyScope` in `packages/shared/src/api/endpoints.ts`). An endpoint without one refuses every key. Among them: sign-in and sign-up, the Users page, platform apps, connecting, refreshing or removing channels, workspace settings, marking notifications read, the doctor, media bytes, and the API keys page itself.
- **The decisions the engine leaves to a person stay with a person.** A key may not mark an unclear post as live or as not posted, resume a missed post, or skip the rest of a thread (engine.md I11).
- **A key without `schedule` cannot decide what goes out or when.** It can prepare drafts; giving one a time needs the user in the app, or a key with `schedule`.
- Everything a key does goes through the same routes and engine functions as the web app. **There is no second way to publish.** Posts made with a key are marked `source: api`.

### 3. How a request with a key is judged

1. A request with a key **and** a session cookie is refused (400 `key_and_cookie`).
2. A wrong, malformed, revoked or expired key, or one whose user is disabled, gets the same answer (401 `bad_api_key`).
3. An endpoint without a scope: 403 `key_not_allowed`. Without the scope it names: 403 `key_scope`.
4. **The Origin rules do not apply to a key request with no cookie.** They exist because a browser attaches the session cookie by itself, so another website could use it. A browser never adds an Authorization header by itself, so there is nothing to borrow.
5. **At most 60 changes a minute per key** (POST, PUT, PATCH, DELETE), counted in the web process: 429 `key_rate_limited` with `Retry-After`. It stops a looping program from filling the database; it is not a security boundary.

### 4. The guard against duplicate posts (`clientRef`)

1. `POST /api/pieces` takes an optional `clientRef`: the program's own name for the post, for example `thecube-sc26/01/yt-main` (letters, digits and `. _ : / @ -`, up to 200 characters).
2. **The same `clientRef` twice in a workspace gives back the post made the first time** (200, header `x-cloudy-replayed: true`), never a second post. If the second request carries a different post, it is refused (409 `client_ref_conflict`, with the id of the post that holds the name).
3. The name is kept in its own table (`piece_client_ref`), written in the same transaction as the post. **A unique key on (workspace, name) decides between two requests that race.** The loser's whole transaction, post included, is rolled back, and it answers as a repeat.
4. It is outside `engine/`, as campaign labels are, and the engine never reads it.
5. It works from the browser as well, and it is optional.

### 5. Posts from text alone

`doc` (the editor's document) may be left out of `POST /api/pieces`. The server then builds it from `text`, one paragraph per line, so a program never depends on the editor's format.

### 6. Database

Migration **0008** adds `api_key` and `piece_client_ref`. Both are tenant tables, with `workspace_id`, the `(workspace_id, id)` key and composite foreign keys, like the others. It is numbered 0008, not 0007, because 0007 belongs to the parked clip-submissions change in the local copy. Migrations may skip a number but never share one, and a later file is refused on an install where an earlier number was applied after it. If that change is ever deployed, it needs a new number above 0008.

The one statement that looks across workspaces is the key lookup by hash. It cannot name a workspace, because the key is how a program says which one. It is listed in the test allow-list with that reason.

## Consequences

- A program on the owner's PC (the uploader of the upload automation plan, or an AI) can upload media and create, schedule, move and cancel posts, and read their state and links, without a browser.
- Re-running a hand-off can no longer double a post, as long as the program names each post.
- A leaked key can do what its scopes allow in one workspace until it is revoked or expires. It can never reach other users, platform apps or channels, and never make keys. Keep keys out of chats, documents and project folders.
- The write limit is per web process. Hostinger normally runs one; if it ever ran several, the limit would be that many times higher.

## Rejected

- **Letting scripts use the session cookie.** It is a full-account credential with a 30-day life, it cannot be scoped, and it would have meant weakening the Origin rules for cookies.
- **Storing `clientRef` on the piece row.** It would change engine code and the engine's tables for something the engine never needs.
- **An MCP server first.** A local MCP server can be a thin layer over these same keys later (plan Phase E). Keys and scopes are the part that must live in Cloudy.

## Open

- A small local MCP server over the same API, so any Claude chat can use Cloudy (the owner's "sort of like an MCP" request). Not built.
- Showing which key made a post. Posts are marked `api`, but the key is not recorded.
