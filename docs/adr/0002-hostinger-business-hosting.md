# 0002: Run on Hostinger Business web hosting, with the engine driven by cron

- Status: Accepted (hosting target). The cron design is **proposed** until the hosting test confirms it.
- Date: 2026-11-12
- Deciders: owner. Drafted with Claude for the owner's review.

## Context

The owner already pays for a Hostinger Business web hosting plan and wants Cloudy at `cloudy.vernatix.com` on it, deployed from a GitHub repository. Hostinger's documentation says:

- a Node.js website runs on demand and is stopped after a period without traffic;
- queue workers and endless timers are not supported;
- an app listens on one port and each request is stopped after 120 seconds;
- every deploy overwrites the build folders;
- cron jobs are available (one command each, stopped after 30 minutes);
- the database is MariaDB/MySQL; there is no PostgreSQL.

The CloudClipp engine assumes an always-on process with a 5-second dispatcher loop.

## Decision

1. **Target Hostinger Business web hosting.** No VPS, Docker or second paid service.
2. **The web process does no background work.** It only reads and writes rows.
3. **The engine runs from cron** (proposed): a tick starts every minute, takes a database lock so only one runs, and loops for about 55 seconds. A second cron lane does long, resumable media work and stops itself before the 30-minute limit.
4. **Deploys happen only by pushing to the GitHub repository.**

## Consequences

- The engine's at-most-once guarantee does not depend on the process staying alive, so a killed cron run is the crash case the chaos suite already covers.
- Posts due inside a tick are committed on their due second. Between ticks, pick-up can take up to about a minute.
- YouTube keeps using the platform's own scheduled publish, so video goes live on time even if the server is down.
- `docs/spec/engine.md` §6 and §13.6 need a "Cloudy on Hostinger" section before the runtime is built.

## Open until the hosting test (docs/hosting-facts.md)

Whether cron really runs every minute, and whether a data folder outside the build folders survives a deploy. If either fails, the fallback is an outside service calling a protected tick URL every minute, or a Hostinger VPS.

## Alternatives considered

- **Hostinger VPS.** CloudClipp would run almost unchanged on Postgres. Rejected for now: extra cost, and the owner wants to use the plan they have.
- **An in-process timer on the web app.** Rejected: Hostinger stops idle apps and does not keep timers alive.
