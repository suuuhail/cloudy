/**
 * Row fixtures that need nothing but a database handle. (./fixtures.ts re-exports them next to
 * the in-process app; tests of the database layer import from here, so they do not load the app.)
 *
 * Pass `t.dbs.owner`: these set rows up for the test and are not code under test.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import { databaseInfoOf } from '../../src/db/pool';
import type { DB } from '../../src/db/types';

/** Inserts a workspace. */
export async function createWorkspace(owner: Kysely<DB>, opts: { name?: string; timezone?: string } = {}): Promise<string> {
  const id = randomUUID();
  await owner
    .insertInto('workspace')
    .values({ id, name: opts.name ?? `ws-${id.slice(0, 8)}`, timezone: opts.timezone ?? 'UTC' })
    .execute();
  return id;
}

/**
 * Inserts a sign-in user row directly (no password), past the single-owner rule.
 *
 * The trigger `user_first_only` reads the session variable @cloudy_allow_additional_users. The
 * variable is set on **a connection of its own, which is closed afterwards**, never on a pooled
 * one: a pooled connection goes on to serve other queries, and one missed reset would leave a
 * session on which the single-owner rule is off. (The pool would close such a connection instead
 * of handing it on, see db/pool.ts, but an override does not belong there in the first place.)
 *
 * A user made this way does not take the owner slot. The next plain insert (a sign-up through the
 * API) still becomes the owner.
 */
export async function createUser(owner: Kysely<DB>, opts: { email?: string; name?: string } = {}): Promise<string> {
  const id = randomBytes(16).toString('hex');
  const conn = await databaseInfoOf(owner).openDedicated({ applicationName: 'cloudy-test-user', extraSessionSetup: ["SET @cloudy_allow_additional_users = 'on'"] });
  try {
    await conn.run('INSERT INTO `user` (`id`, `name`, `email`, `emailVerified`, `image`) VALUES (?, ?, ?, ?, NULL)', [
      id,
      opts.name ?? 'Test user',
      opts.email ?? `${id}@example.com`,
      false,
    ]);
  } finally {
    await conn.close();
  }
  return id;
}

export async function addMember(owner: Kysely<DB>, workspaceId: string, userId: string): Promise<void> {
  await owner.insertInto('member').values({ workspace_id: workspaceId, user_id: userId, role: 'owner' }).execute();
}
