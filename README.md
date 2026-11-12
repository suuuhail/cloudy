# Cloudy

A posting scheduler for one owner, at `cloudy.vernatix.com`. It publishes every post **exactly once, on time**, or tells you before it was due. You sign in to a single account and connect as many YouTube channels, Instagram accounts and LinkedIn profiles as you like.

**Status (2026-11-12):** the app runs locally. What is deployed to Hostinger today is only a small hosting test. See [docs/PLAN.md](docs/PLAN.md) for the phases.

## How deploys work

Pushing to the `main` branch of this repository makes Hostinger build and deploy it. There is no other way to deploy.

Hostinger runs `npm install` and `npm run build` at the repository root, then starts `dist/server.js`. Today that is the hosting test app in `spike/`. When the Cloudy app is ready for Hostinger (Phase 3), the same root build will produce the app instead, so the Hostinger settings never change:

| Hostinger setting | Value |
|---|---|
| Framework | Hono |
| Node.js version | 22 |
| Entry file | `dist/server.js` |
| Output directory | empty |

Secrets are never in this repository. They live in hPanel → Environment variables.

## What is where

| Path | What |
|---|---|
| `package.json`, `build.mjs`, `tsconfig.json` | The build Hostinger runs |
| `spike/` | The hosting test app and its probe: [spike/README.md](spike/README.md) |
| `app/` | The Cloudy app (server, web app, shared code) |
| `docs/PLAN.md` | The plan |
| `docs/hosting-facts.md` | What the Hostinger plan really does, as measured |
| `docs/spec/` | Specifications: the publishing engine, connectors, campaigns, screens, platform rules |
| `docs/adr/` | Decision records |
| `tools/clean-room/` | The clean-room identifier check |
| `CLAUDE.md`, `.claude/` | Rules for AI sessions working here |

## Run the app on your PC

The app still uses a local Postgres until the MariaDB port (Phase 2).

```bash
cd app
```

```bash
npm install
```

```bash
npm run setup
```

```bash
npm run db:start
```

```bash
npm run migrate
```

```bash
npm run dev
```

Then open <http://localhost:5173> and sign up. The first account becomes the owner. The full walkthrough is in [app/docs/guides/run-locally.md](app/docs/guides/run-locally.md).

## Checks

From `app/`:

```bash
npm run typecheck
```

```bash
npm test
```

```bash
npm run test:chaos
```

```bash
npm run clean-room
```

## Rules

Read [CLAUDE.md](CLAUDE.md) first. In short: clean room, publishing follows `docs/spec/engine.md`, a campaign is only a label, one owner, secrets stay out of the repository, and deploys happen only by pushing here.
