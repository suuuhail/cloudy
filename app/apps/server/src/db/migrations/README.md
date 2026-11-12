# SQL migrations

Plain `.sql` files named `NNNN_snake_case_name.sql`, applied in order by `npm run migrate`
(`src/db/migrate.ts`): each file in its own transaction, recorded in `schema_migrations`, serialised
with `pg_advisory_lock`. Nothing runs at boot; the server refuses to start while any file is pending.

**Never edit an applied migration** (the runner stores a checksum and refuses to continue when a file
changed). Add a new file instead, and update `src/db/types.ts` in the same change.

## Reserved number ranges

Builders work in parallel, so each owns a range. Take the next free number inside your range.

| Range       | Owner                                   | Examples                                                   |
|-------------|-----------------------------------------|------------------------------------------------------------|
| 0001-0099   | foundation                              | 0001 roles/grants/extensions, 0002 Better Auth, 0003 core |
| 0100-0199   | engine (`src/engine`, `src/events`)     | dispatcher heartbeat, rate-usage log, extra indexes        |
| 0200-0299   | connectors (`src/connectors`, connect flows) | OAuth state/PKCE store, sandbox tables                 |
| 0300-0399   | media (`src/media`)                     | rendition/job bookkeeping, extra media columns            |
| 0400-0499   | labels and other non-engine content     | 0400 campaigns                                             |

Rules for every tenant table (CLAUDE.md): `workspace_id uuid not null`, row-level security with the
policy `workspace_id = cc_current_workspace_id()`, `unique (workspace_id, id)` and composite
`(workspace_id, x_id)` foreign keys. New tables get app/worker privileges automatically from the
default privileges set in 0001; tighten them explicitly when a table is append-only or engine-owned.
Add an `updated_at` trigger: `create trigger <t>_touch_updated_at before update on <t> for each row
execute function cc_touch_updated_at();`.

Migration 0001 is idempotent and cluster-safe because roles are cluster-wide: the test helpers apply
all migrations to a fresh temporary database per test file, in parallel.
