# Server test helpers

Integration tests run against the dev Postgres server. Start it once with `npm run db:start`.

## A database per test file

```ts
import { describe, expect, it } from 'vitest';
import { useTestDatabase } from '../helpers/db';
import { createWorkspace } from '../helpers/fixtures';
import { withWorkspaceOn } from '../../src/db/index';

const tdb = useTestDatabase();            // beforeAll: create + migrate; afterAll: drop
// useTestDatabase({ queues: true })      // also installs the pg-boss schema and cc.* queues

describe('my feature', () => {
  it('works', async () => {
    const t = tdb();                       // { name, ownerUrl, appUrl, workerUrl, dbs, drop }
    const ws = await createWorkspace(t.dbs.owner);
    const rows = await withWorkspaceOn(t.dbs.app, ws, (trx) => trx.selectFrom('channel').selectAll().execute());
    expect(rows).toEqual([]);
  });
});
```

- `t.dbs.owner`: owner role (superuser in dev) for setup and assertions that must see everything.
- `t.dbs.app`: the runtime role, subject to RLS. Use `withWorkspaceOn(t.dbs.app, workspaceId, fn)`.
- `t.dbs.worker`: the engine role (BYPASSRLS).
- Need a different lifetime? `const t = await createTestDatabase(opts)` and `await t.drop()`.
- Code that uses the process-wide `withWorkspace()` / `appDb()`: call `setDatabases(t.dbs)` in `beforeAll`
  (each test file runs in its own module context).

Databases are named `cc_test_<time>_<random>`; leftovers older than 2 hours are dropped automatically.
Set `TEST_DATABASE_URL` (an owner URL) to use another server.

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
`createUser()` inserts extra users directly (it lifts the single-owner trigger for that insert only).
