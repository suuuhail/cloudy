# Cloudy

A posting scheduler for one owner, hosted at `cloudy.vernatix.com` on Hostinger Business web hosting. Its promise: **every post goes out exactly once, on time, and if it can't, the owner hears about it before it was due.** The owner signs in to a single account and connects many channels per platform (several YouTube channels, several Instagram accounts, several LinkedIn profiles).

Cloudy is built from CloudClipp's scheduler code (our own code), re-engineered for Hostinger.

- Plan: `docs/PLAN.md`
- Engine specification (the source of truth for publishing behaviour): `docs/spec/engine.md`
- Campaign labels: `docs/spec/campaigns.md`
- Platform rules: `docs/spec/platforms/` (Instagram, YouTube, LinkedIn)
- What the hosting really does: `docs/hosting-facts.md`
- Decision records: `docs/adr/`

## Repository layout

| Path | What |
|---|---|
| `package.json`, `build.mjs` | The build Hostinger runs. It must produce `dist/server.js` |
| `spike/` | Phase 0 hosting test app (what is deployed today) |
| `app/` | The Cloudy app: `apps/server`, `apps/web`, `packages/shared`, `docs/guides` (bundled into the web app). Its own `package.json`; run npm commands from inside `app/` |
| `docs/` | Plan, hosting facts, specs, decision records |
| `tools/clean-room/` | Identifier check |

## Clean-room rules (hard rules, no exceptions)

This product is an independent implementation. It must not be derived from Postiz (AGPL-3.0) or any other copyleft scheduler.

1. **Never open, read, search, quote or summarise Postiz source code.** That covers the local reference at `C:\Users\user\Downloads\postiz-reference`, the GitHub repo `gitroomhq/postiz-app`, and any fork, mirror, gist or code snippet of it. The reference folder is blocked in `.claude/settings.json`. Do not try to get around that block with other tools, copies, or by asking a subagent. Do not use the Postiz skill or plugin.
2. **Allowed inputs:** the files in `docs/`, official platform developer documentation (Meta, Google/YouTube, LinkedIn and so on), official Hostinger documentation, and the documentation of libraries we depend on.
3. **If a spec is unclear or missing something, stop and say so.** Do not fill the gap from memory of how Postiz or another scheduler does it. The owner updates the spec.
4. **Use only our own names** for entities, modules, files, functions, error kinds and UI text. `tools/clean-room/check.sh` fails if a distinctive Postiz identifier appears in code. If the identifier is genuinely needed, mark that line with `clean-room-allow`.
5. **Record design decisions as ADRs** in `docs/adr/` (dated, plain language, written by the owner or reviewed by them).
6. **Analyst work runs in a separate session** started in the reference folder, never in this project.

## Deploy rules

- **The only way to deploy is a push to the GitHub repository's `main` branch.** Hostinger builds and deploys it.
- **Never use the Hostinger plugin, connector or API**, for reading or writing. It is denied in `.claude/settings.json`. The owner makes hPanel changes by hand.
- Never upload files to the server or edit them there. A change that is not in the repository is not deployed.
- **Commit or push only when the owner asks.**
- The Hostinger settings stay fixed: framework Hono, Node 22, entry file `dist/server.js`. Keep the root build producing that file.

## Engineering rules

- **MariaDB on the Hostinger plan is the only stateful service** (ADR 0003). Do not add Redis, a workflow server or another datastore without a new ADR. Until the port lands, the code under `app/` runs on Postgres locally.
- **The web process does no background work** (ADR 0002). Scheduling and publishing run from cron.
- **Publishing follows `docs/spec/engine.md` exactly.** Commit an attempt row before any request leaves. Never re-send after an unknown outcome; reconcile instead. Never retry POST/PUT in the HTTP client. The engine owns retries.
- **A campaign is a label only** (`docs/spec/campaigns.md`). It must never change what is published, when, or the state of a delivery. Keep campaign code outside `engine/`.
- **One owner** (ADR 0004). Do not build sign-up for other people, invites, teams or an admin console. Keep `workspace_id` on every tenant table and in every query.
- **Secrets never appear in the repository, job payloads, logs, errors or API responses.** They live in hPanel environment variables and local `.env` files that Git ignores. Pass ids and decrypt inside the worker at call time.
- **Schema changes ship as SQL migration files** run by an explicit migrate step. Never push the schema at boot.
- TypeScript runs in `strict` mode with null checks on. No `any` in engine or connector code.
- Engine and connector changes need tests: transition-table property tests, the connector contract kit, and the chaos suite (`docs/spec/engine.md` §14). The owner reviews engine code line by line before it is deployed.
- Keep scope inside `docs/PLAN.md` §8 ("Do not build").

## Checks before a change is pushed

Run from `app/`: `npm run typecheck`, `npm test` (needs `npm run db:start`), `npm run test:chaos` for engine changes, `npm run clean-room`, `npm run build`.
Run from the repository root: `npm run typecheck`, `npm run build`.
