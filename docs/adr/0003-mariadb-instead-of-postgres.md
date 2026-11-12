# 0003: MariaDB instead of Postgres

- Status: Accepted
- Date: 2026-11-12
- Deciders: owner. Drafted with Claude for the owner's review.

## Context

CloudClipp uses PostgreSQL as its only stateful service and leans on it: partial unique indexes for the attempt ledger, `SKIP LOCKED`, a Postgres-only job queue, `LISTEN/NOTIFY`, advisory locks and row-level security. Hostinger web hosting offers MariaDB only (ADR 0002).

## Decision

**Cloudy's only stateful service is the MariaDB database on the Hostinger plan.** The data layer is ported:

| Postgres feature | MariaDB replacement |
|---|---|
| Partial unique indexes (ledger rules I2, I3) | Generated columns with unique indexes |
| Job queue library | A small job table claimed with `SKIP LOCKED` |
| `LISTEN/NOTIFY` | Polling inside the cron tick |
| Advisory locks | `GET_LOCK` |
| Row-level security | Not needed with one workspace (ADR 0004); workspace filters and composite foreign keys stay |

## Consequences

- About one to two weeks of porting, gated by the existing engine tests, the ledger race test and the chaos suite.
- MariaDB must be 10.6 or newer. The hosting test checks the version and every feature above on the real server.
- Local development and tests need a MariaDB at the same version.
- Until the port lands, the code under `app/` still runs on Postgres locally.

## Alternatives considered

- **An external Postgres (Supabase).** Keeps row-level security and most SQL. Rejected by the owner: a second vendor, internet latency on every query, and free-tier limits that would become part of reliability.
