# Server test helpers

Tests that touch the database run against the dev MariaDB. Start it once with `npm run db:start`
(MariaDB 11.8, the version Hostinger runs, with the same 20 s idle limit).

## A database per test file

```ts
import { describe, expect, it } from 'vitest';
import { useTestDatabase } from '../helpers/db';
import { createWorkspace } from '../helpers/fixtures';      // or '../helpers/rows' (no app code loaded)

const tdb = useTestDatabase();            // beforeAll: create + migrate; afterAll: drop

describe('my feature', () => {
  it('works', async () => {
    const t = tdb();                       // { name, url, dbs, workspaceFilter, drop, … }
    const ws = await createWorkspace(t.dbs.owner);
    const rows = await t.dbs.app.selectFrom('channel').selectAll().where('workspace_id', '=', ws).execute();
    expect(rows).toEqual([]);
  });
});
```

The database is built by the real `migrate()` from `src/db/migrations-mariadb`. There are no roles
on MariaDB: every handle connects as the same database user.

- `t.dbs.app` and `t.dbs.worker`: what the code under test uses. One handle over one pool, as in
  production. **That pool carries the workspace-filter check** (below).
- `t.dbs.owner`: the test's own handle, a second small pool without the check, for setting rows
  up and looking at them across workspaces. Code under `src/` never uses it (a static test checks).
- `t.url` (also as `ownerUrl`, `appUrl`, `workerUrl`, all the same) is the connection URL.
- Need a different lifetime? `const t = await createTestDatabase(opts)` and `await t.drop()`.
  `createEmptyTestDatabase()` gives a database with nothing in it.
- Code that uses the process-wide `withWorkspace()` / `appDb()`: call `setDatabases(t.dbs)` in
  `beforeAll` (each test file runs in its own module context).

Databases are named `cc_test_<time>_<random>`. While one is in use, its process holds the
server-wide lock `cloudy-test:<name>`. A run that is killed (Ctrl+C, a crashed worker) cannot drop
its databases, but its locks die with it: the next run drops every database of exactly that name
form that is older than a minute and whose lock is free. A database that merely starts with
`cc_test_` is never touched. Set `TEST_DATABASE_URL` (a `mysql://` URL whose user may create
databases) to use another server.

## The workspace-filter check: the proof that replaces row-level security

MariaDB cannot hide another workspace's rows; every statement must name its workspace. On the pool
behind `dbs.app` and `dbs.worker` **the text of every statement is read on its way to the
server**, and a statement that touches a tenant table without a `workspace_id` condition on that
table **fails the test**, with a message that names the table and shows the SQL. Because it sits
below Kysely, it reads everything alike: the query builder, raw `sql` templates,
`CompiledQuery.raw`, a handle without plugins, a stream, a dedicated connection opened from the
handle. The check also fails the test after the fact if the code under test caught the error.
Details and the exact rules: the header of `workspace-filter.ts`. In short:

- `workspace_id = <value>` or `in (<values>)` (also in a row comparison `(workspace_id, id) = (?, ?)`),
  joined with AND at the top of WHERE or of an inner join's ON. Under OR it counts only when every
  branch has it; under NOT, in a function, a CASE, the select list or ORDER BY it does not count.
  A value is a parameter or a literal, never a column, an expression or a subquery.
- Each tenant table needs its own condition, or a join on `workspace_id` to a table that has one.
  A join through another key alone (`part.delivery_id = delivery.id`) is not enough. With more
  than one tenant table in a statement, qualify `workspace_id` with the table or alias.
- The ON of a LEFT JOIN filters only the joined table: filter the left table in WHERE.
- Subqueries, derived tables, CTEs and the arms of a UNION are checked as queries of their own. A
  derived table or CTE can be joined on the workspace only if it passes a filtered table's
  `workspace_id` through.
- The `workspace` table is checked by its `id`.
- **`onDuplicateKeyUpdate()` and REPLACE on a tenant table are refused.** They change whichever
  row holds the unique key, also another workspace's, and no foreign key is asked. Use
  `upsertInWorkspace(db, table, { values, key, update })` from `src/db/index.ts`.
- PREPARE / EXECUTE / HANDLER / CALL, and any statement that names a tenant table where the check
  cannot read it (DDL, more than one statement in a text), are refused.

A deliberate statement over all workspaces (the engine's dispatcher and sweeper, finding a user's
workspace at sign-in) is wrapped where it is written, **one statement at a time**, naming the
tables it scans:

```ts
import { acrossWorkspaces } from '../db/index';
const due = await acrossWorkspaces({ reason: 'dispatcher: claims due jobs of every workspace', tables: ['engine_job'] }, () =>
  db.selectFrom('engine_job')….execute(),
);
```

That lets through the first unfiltered statement inside the call, on those tables only (pass
`statements: 2` when the call really runs two). Anything else inside it, also a callback or a
timer it starts, is checked as usual. Every such call in `src/` must be written with a literal
reason and table list and be listed with the same reason, tables and statements in
`cross-workspace-allowed.ts`: a test compares the list with the source, and at run time an
exemption that is not on the list is refused. In a test, give a reason that starts with `test:`
(or simply read through `t.dbs.owner`).

To switch the check off for one test file while its area is being converted:

```ts
const tdb = useTestDatabase({ workspaceFilter: false });   // TODO(port): remove when <area> names its workspaces
```

`t.workspaceFilter.allowed` lists what ran inside `acrossWorkspaces()`; `t.workspaceFilter.violations`
what broke the rule since the last test; `t.workspaceFilter.enabled = false` switches it off for a
few lines.

## More than one user

An install has one owner: a trigger refuses a second `user` row. The trigger reads a session
variable, and a pool has many sessions, so there are two ways past it in tests:

- `createUser(t.dbs.owner)` inserts one extra user on a connection of its own, which is closed
  afterwards (an override never goes on a pooled connection). A user made this way does not take
  the owner slot: the next sign-up through the API still becomes the owner.
- `useTestDatabase({ allowAdditionalUsers: true })` switches the rule off on every connection of
  that test database, for suites that sign up several users through the API.

The same holds for `@cloudy_maintenance` (pruning the logs): set it on
`databaseInfoOf(db).openDedicated()` and close that connection. The pool closes a connection on
which a borrower ran a SET or left a transaction open instead of handing it on, so a leftover
cannot reach another query, but do not rely on that for an override.

## The HTTP app in-process

```ts
import { createTestApp, jsonInit, signUp } from '../helpers/fixtures';

const t = tdb();
const ta = createTestApp(t);                                  // stubs for media/engine; fetch injectable
const cookie = await signUp(ta, { timezone: 'Europe/London' }); // first user = owner
const res = await ta.app.request('/api/me', { headers: { cookie } });
await ta.app.request('/api/workspace', jsonInit(ta.deps, 'PATCH', { name: 'Acme' }, cookie));
```

Mutating requests must carry `origin: deps.config.appOrigin` (`jsonInit` does it).

## What differs from Postgres, in tests

- Bind `Date` objects, never ISO strings (`'2026-01-01T00:00:00Z'` is refused). The column types
  no longer accept a string.
- JSON columns are written with `toJson(value)`; an object or array bound as a parameter is an
  error. They come back parsed. A JSON column takes at most 31 nested objects and arrays;
  `toJson()` throws `JsonNotStorableError` for more (`jsonNesting(value)` tells the depth).
- `UPDATE … RETURNING` and `ON CONFLICT` do not exist; the query builder refuses them with a
  message that says what to write instead. `INSERT … RETURNING` and `DELETE … RETURNING` work.
- A refusal is recognised by its number, not its text: `isDuplicateKey(err)`, `isSignal(err)`
  (a trigger said no), `isCheckViolation(err)`, `isForeignKeyViolation(err)`, and
  `constraintOf(err)` for the key or constraint name (`src/db/errors.ts`). An error message never
  holds a bound value: where the server quotes one it reads `'…'`.
- `count(*)` needs no cast and is a number. A boolean computed in SQL (`exists (…)`) is 0 or 1.
- Text compares exactly in case and accents, but **trailing spaces are ignored**: `'a' = 'a '`,
  in WHERE and in unique keys.
- A connection that is silent for 20 s is closed by the server. Do not hold a transaction or a
  `db.connection()` open across a long wait.
- `retryOnDeadlock(db, async (trx) => …)` starts the transaction itself and takes the root
  handle; it refuses a transaction.
