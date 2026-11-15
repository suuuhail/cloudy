/**
 * Replaces the Postgres test "members see their workspace through app.user_id": the database
 * showed a signed-in user only the workspaces they belong to. Now the lookup itself filters by
 * the user, and this is the test of that filter: with two users in two workspaces, each gets
 * their own and never the other's.
 *
 * The lookup cannot carry a workspace condition (it is how the workspace is found), so it is one
 * of the listed `acrossWorkspaces()` exemptions; this test also proves it is recorded as one.
 */
import { describe, expect, it } from 'vitest';
import { ensureUserWorkspace, findMembership, hasAnyUser } from '../../src/auth/workspace';
import { useTestDatabase } from '../helpers/db';
import { addMember, createUser, createWorkspace } from '../helpers/rows';

const tdb = useTestDatabase();

describe('finding a user’s workspace', () => {
  it('returns each user their own workspace, and nothing for a stranger', async () => {
    const { dbs, workspaceFilter } = tdb();
    expect(await hasAnyUser(dbs.app)).toBe(false);
    const a = await createWorkspace(dbs.owner, { name: 'A' });
    const b = await createWorkspace(dbs.owner, { name: 'B' });
    const ua = await createUser(dbs.owner);
    const ub = await createUser(dbs.owner);
    const stranger = await createUser(dbs.owner);
    await addMember(dbs.owner, a, ua);
    await addMember(dbs.owner, b, ub);
    expect(await hasAnyUser(dbs.app)).toBe(true);

    workspaceFilter.reset();
    expect(await findMembership(dbs.app, ua)).toEqual({ workspaceId: a, role: 'owner' });
    expect(await findMembership(dbs.app, ub)).toEqual({ workspaceId: b, role: 'owner' });
    expect(await findMembership(dbs.app, stranger)).toBeNull();
    // The lookup is a listed exemption, not an unnoticed unfiltered query.
    expect(workspaceFilter.violations).toEqual([]);
    expect(workspaceFilter.allowed.every((q) => q.table === 'member')).toBe(true);
    expect(workspaceFilter.allowed.length).toBeGreaterThan(0);
  });

  it('creates a user’s workspace once, also when two requests ask at the same time', async () => {
    const { dbs } = tdb();
    const user = await createUser(dbs.owner, { name: 'Racer' });
    const results = await Promise.all(Array.from({ length: 4 }, () => ensureUserWorkspace(dbs.app, { id: user, name: 'Racer' }, 'Europe/London', { defaultStorageLimitMb: 5120 })));
    expect(new Set(results.map((r) => r.workspaceId)).size).toBe(1);
    const members = await dbs.owner.selectFrom('member').select('workspace_id').where('user_id', '=', user).execute();
    expect(members).toHaveLength(1);
    const workspace = await dbs.owner.selectFrom('workspace').select(['timezone', 'storage_limit_mb']).where('id', '=', members[0]?.workspace_id ?? '').executeTakeFirstOrThrow();
    expect(workspace.timezone).toBe('Europe/London');
    // Not the install's owner: the user's workspace gets the default storage cap (ADR 0009 §3).
    expect(workspace.storage_limit_mb).toBe(5120);
  });
});
