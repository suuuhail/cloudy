/**
 * The workspace-filter check (test/helpers/workspace-filter.ts) itself.
 *
 * It reads the text of every statement on its way to the server, so the same rules hold for the
 * query builder, raw templates, `CompiledQuery.raw`, a handle without plugins and a dedicated
 * connection. Proven here: it catches a tenant table without a `workspace_id` condition in every
 * shape the reviewers got past the first version with (a condition under OR / NOT / in the select
 * list, a multi-table UPDATE, a raw table source, a column compared with itself, statements that
 * never met the query compiler, the ON of an outer join, a derived table that only looks filtered,
 * upserts, tables reached without FROM / JOIN / UPDATE); it lets correct statements through; and
 * the allow-list (`acrossWorkspaces`) covers one statement on named tables, no more.
 */
import { randomUUID } from 'node:crypto';
import { CompiledQuery, sql, type Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { acrossWorkspaces, upsertInWorkspace, UpsertConflictError, withWorkspaceOn } from '../../src/db/index';
import { databaseInfoOf } from '../../src/db/pool';
import { TENANT_TABLES, type DB } from '../../src/db/types';
import { createTestDatabase, useTestDatabase } from '../helpers/db';
import { createWorkspace } from '../helpers/rows';
import { checkSqlText, WorkspaceFilterError, type WorkspaceFilterProblem } from '../helpers/workspace-filter';

const tdb = useTestDatabase();
const ws = randomUUID();
const other = randomUUID();

// Most tests here break the rule on purpose: forget what they recorded before the file's own
// after-each check (registered by useTestDatabase, which runs after this one) looks.
afterEach(() => {
  tdb().workspaceFilter.reset();
});

type Runnable = { execute(): Promise<unknown> };

/** The statement is refused before it reaches the server; returns the error. */
async function refused(query: Runnable | (() => Runnable | Promise<unknown>), table: string, problem: WorkspaceFilterProblem = 'no-filter'): Promise<WorkspaceFilterError> {
  let err: unknown = null;
  try {
    const q = typeof query === 'function' ? query() : query;
    await (q !== null && typeof q === 'object' && 'execute' in q ? (q as Runnable).execute() : q);
  } catch (e) {
    err = e;
  }
  expect(err, `expected a statement on ${table} to be refused (${problem})`).toBeInstanceOf(WorkspaceFilterError);
  const e = err as WorkspaceFilterError;
  expect(e.violations.filter((v) => v.problem === problem).map((v) => v.table)).toContain(table);
  expect(e.message).toMatch(/SQL: \S/);
  // It was recorded for the after-each check as well; this test expected it.
  expect(tdb().workspaceFilter.violations.length).toBeGreaterThan(0);
  tdb().workspaceFilter.violations.length = 0;
  return e;
}

/** A missing filter on `table`, reported as a SELECT, UPDATE or DELETE. */
async function caught(query: Runnable | (() => Runnable), table: string, statement: 'SELECT' | 'UPDATE' | 'DELETE'): Promise<WorkspaceFilterError> {
  const e = await refused(query, table);
  expect(e.message).toContain(`this ${statement} touches the tenant table "${table}"`);
  return e;
}

async function passes(query: Runnable): Promise<void> {
  await query.execute();
  expect(tdb().workspaceFilter.violations).toEqual([]);
}

const app = (): Kysely<DB> => tdb().dbs.app;
const raw = (q: ReturnType<typeof sql>): Runnable => ({ execute: () => q.execute(app()) });

/** What the text check says about a statement: `problem table`, sorted. */
const says = (text: string): string[] =>
  checkSqlText(text, 'cloudy')
    .map((v) => `${v.problem} ${v.table}`)
    .sort();

describe('query builder', () => {
  it('catches a select, an update and a delete without a workspace condition, and names table and SQL', async () => {
    const db = app();
    const select = await caught(db.selectFrom('delivery').selectAll().where('state', '=', 'scheduled'), 'delivery', 'SELECT');
    expect(select.message).toContain('select * from `delivery` where `state` = ?');
    expect(select.message).toContain('acrossWorkspaces');
    await caught(db.selectFrom('delivery').select('id'), 'delivery', 'SELECT');
    await caught(db.selectFrom('delivery').select('id').where('id', '=', randomUUID()), 'delivery', 'SELECT');

    const update = await caught(db.updateTable('channel').set({ display_name: 'x' }).where('id', '=', randomUUID()), 'channel', 'UPDATE');
    expect(update.message).toContain('update `channel` set `display_name` = ? where `id` = ?');
    // Writing the workspace is not filtering by it.
    await caught(db.updateTable('piece').set({ workspace_id: ws }).where('id', '=', randomUUID()), 'piece', 'UPDATE');

    const del = await caught(db.deleteFrom('oauth_state').where('expires_at', '<', new Date()), 'oauth_state', 'DELETE');
    expect(del.message).toContain('delete from `oauth_state` where `expires_at` < ?');
    await caught(db.deleteFrom('campaign').where('id', '=', randomUUID()).returning('id'), 'campaign', 'DELETE');
  });

  it('nothing was sent to the server by a refused query', async () => {
    const { dbs } = tdb();
    const a = await createWorkspace(dbs.owner);
    const piece = await dbs.owner.insertInto('piece').values({ workspace_id: a, base_text: 'kept' }).returning('id').executeTakeFirstOrThrow();
    await caught(dbs.app.deleteFrom('piece').where('id', '=', piece.id), 'piece', 'DELETE');
    await caught(dbs.app.updateTable('piece').set({ base_text: 'changed' }).where('id', '=', piece.id), 'piece', 'UPDATE');
    expect((await dbs.owner.selectFrom('piece').select('base_text').where('id', '=', piece.id).executeTakeFirstOrThrow()).base_text).toBe('kept');
  });

  it('passes correct queries', async () => {
    const db = app();
    await passes(db.selectFrom('delivery').selectAll().where('workspace_id', '=', ws).where('state', '=', 'scheduled'));
    await passes(db.selectFrom('delivery').select('id').where('id', '=', randomUUID()).where('workspace_id', '=', ws));
    await passes(db.selectFrom('delivery as d').select('d.id').where('d.workspace_id', '=', ws));
    await passes(db.selectFrom('delivery').select('id').where('workspace_id', 'in', [ws, other]));
    await passes(db.selectFrom('delivery').select('id').where((eb) => eb.and([eb('state', '=', 'draft'), eb('workspace_id', '=', ws)])));
    await passes(db.selectFrom('delivery').select('id').where(sql<boolean>`workspace_id = ${ws}`));
    await passes(db.selectFrom('delivery').select('id').where((eb) => eb(eb.refTuple('workspace_id', 'id'), 'in', [eb.tuple(ws, randomUUID()), eb.tuple(other, randomUUID())])));
    await caught(db.selectFrom('delivery').select('id').where((eb) => eb(eb.refTuple('piece_id', 'id'), 'in', [eb.tuple(ws, randomUUID())])), 'delivery', 'SELECT');
    await passes(db.updateTable('channel').set({ display_name: 'x' }).where('workspace_id', '=', ws).where('id', '=', randomUUID()));
    await passes(db.deleteFrom('oauth_state').where('workspace_id', '=', ws).where('expires_at', '<', new Date()));
    await passes(db.deleteFrom('campaign').where('workspace_id', '=', ws).where('id', '=', randomUUID()).returning('id'));
    // A claim with a locking read and a limit.
    await passes(db.selectFrom('engine_job').select('delivery_id').where('workspace_id', '=', ws).orderBy('run_at').limit(1).forUpdate().skipLocked());
    // Inside a transaction the same handle checks the same way.
    await withWorkspaceOn(db, ws, async (trx) => {
      await passes(trx.selectFrom('part').select('id').where('workspace_id', '=', ws));
      await caught(trx.selectFrom('part').select('id'), 'part', 'SELECT');
    });
  });

  it('a condition under OR counts only when every branch has it', async () => {
    const db = app();
    await caught(
      db.selectFrom('delivery').select('id').where((eb) => eb.or([eb('workspace_id', '=', ws), eb('state', '=', 'draft')])),
      'delivery',
      'SELECT',
    );
    await passes(db.selectFrom('delivery').select('id').where((eb) => eb.or([eb('workspace_id', '=', ws), eb('workspace_id', '=', other)])));
    await passes(db.selectFrom('delivery').select('id').where('workspace_id', '=', ws).where((eb) => eb.or([eb('state', '=', 'draft'), eb('state', '=', 'scheduled')])));
    // A comparison that is not an equality filters nothing useful.
    await caught(db.selectFrom('delivery').select('id').where('workspace_id', '!=', ws), 'delivery', 'SELECT');
    await caught(db.selectFrom('delivery').select('id').where('workspace_id', 'is not', null), 'delivery', 'SELECT');
    await caught(db.selectFrom('delivery').select('id').where((eb) => eb.not(eb('workspace_id', '=', ws))), 'delivery', 'SELECT');
  });

  it('catches a column compared with itself, however it is written (finding WF-4)', async () => {
    const db = app();
    await caught(db.selectFrom('delivery').select('id').whereRef('workspace_id', '=', 'workspace_id'), 'delivery', 'SELECT');
    await caught(db.selectFrom('delivery').select('id').where('workspace_id', '=', sql.ref<string>('workspace_id')), 'delivery', 'SELECT');
    await caught(db.selectFrom('delivery').select('id').where('workspace_id', '=', sql<string>`workspace_id`), 'delivery', 'SELECT');
    await caught(db.selectFrom('delivery').select('id').where((eb) => eb('workspace_id', '=', eb.fn.coalesce('workspace_id', sql.lit('x')))), 'delivery', 'SELECT');
    await caught(db.selectFrom('delivery').select('id').where((eb) => eb('workspace_id', 'in', [eb.ref('workspace_id')])), 'delivery', 'SELECT');
    // A subquery correlated to the same row says "my workspace is my workspace".
    await caught(
      db
        .selectFrom('delivery')
        .select('id')
        .where((eb) => eb('workspace_id', 'in', eb.selectFrom('delivery as d2').select('d2.workspace_id').whereRef('d2.workspace_id', '=', 'delivery.workspace_id'))),
      'delivery',
      'SELECT',
    );
    // An uncorrelated subquery is not a value either: write the value.
    await caught(
      db.selectFrom('delivery').select('id').where((eb) => eb('workspace_id', 'in', eb.selectFrom('member').select('member.workspace_id').where('member.workspace_id', '=', ws))),
      'delivery',
      'SELECT',
    );
  });

  it('catches a joined table that is not tied to the workspace', async () => {
    const db = app();
    // delivery is filtered, part is joined by its delivery only.
    const err = await caught(
      db.selectFrom('delivery').innerJoin('part', 'part.delivery_id', 'delivery.id').select(['delivery.id', 'part.seq']).where('delivery.workspace_id', '=', ws),
      'part',
      'SELECT',
    );
    expect(err.violations.map((v) => v.table)).toEqual(['part']);
    // Neither is filtered: both are named.
    const both = await caught(db.selectFrom('delivery').innerJoin('part', 'part.delivery_id', 'delivery.id').select('part.seq'), 'part', 'SELECT');
    expect(both.violations.map((v) => v.table).sort()).toEqual(['delivery', 'part']);
    // The filter is on the joined table only: the first one is still open.
    await caught(db.selectFrom('delivery').innerJoin('part', 'part.delivery_id', 'delivery.id').select('part.seq').where('part.workspace_id', '=', ws), 'delivery', 'SELECT');
    await caught(db.selectFrom('delivery').leftJoin('attempt as a', 'a.part_id', 'delivery.id').select('a.id').where('delivery.workspace_id', '=', ws), 'attempt', 'SELECT');
    // An alias is reported with its table.
    const aliased = await caught(db.selectFrom('delivery as d').innerJoin('part as p', 'p.delivery_id', 'd.id').select('p.seq').where('d.workspace_id', '=', ws), 'part', 'SELECT');
    expect(aliased.message).toContain('"part" (as p)');
    // More tables than one in the builder's list forms.
    await caught(db.selectFrom(['delivery', 'part']).select('part.seq').where('delivery.workspace_id', '=', ws), 'part', 'SELECT');
    await caught(db.selectFrom('delivery').crossJoin('part').select('part.seq').where('delivery.workspace_id', '=', ws), 'part', 'SELECT');
  });

  it('catches a multi-table UPDATE (finding WF-2)', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    const a = await createWorkspace(dbs.owner);
    const piece = await dbs.owner.insertInto('piece').values({ workspace_id: a, base_text: 'x' }).returning('id').executeTakeFirstOrThrow();
    const err = await refused(db.updateTable(['delivery as d', 'part as p']).set('p.permalink', 'changed-by-unfiltered-update').whereRef('p.delivery_id', '=', 'd.id'), 'part');
    expect(err.violations.map((v) => v.table).sort()).toEqual(['delivery', 'part']);
    await refused(db.updateTable(['delivery', 'part']).set('part.permalink', 'x').whereRef('part.delivery_id', '=', 'delivery.id').where('delivery.workspace_id', '=', a), 'part');
    await passes(
      db
        .updateTable(['delivery as d', 'part as p'])
        .set('p.permalink', 'fine')
        .whereRef('p.delivery_id', '=', 'd.id')
        .whereRef('p.workspace_id', '=', 'd.workspace_id')
        .where('d.workspace_id', '=', a),
    );
    expect(piece.id).toBeTruthy();
  });

  it('reads a table named through a raw fragment like any other (finding WF-3)', async () => {
    const db = app();
    await refused(db.selectFrom(sql<{ id: string }>`delivery`.as('d')).select('d.id'), 'delivery');
    await refused(db.selectFrom(sql<{ id: string }>`${sql.table('delivery')}`.as('d')).select('d.id'), 'delivery');
    // A table with an index hint written as a fragment: Kysely puts the alias after the hint, which
    // the check cannot place. It is refused as unreadable, not waved through.
    const hint = await refused(db.selectFrom(sql<{ delivery_id: string }>`engine_job force index (engine_job_claim_idx)`.as('j')).select('j.delivery_id'), 'engine_job', 'unreadable');
    expect(hint.message).toContain('unreadable statement');
    await refused(
      db
        .selectFrom('delivery as d')
        .innerJoin(sql<{ id: string; delivery_id: string }>`part`.as('p'), 'p.delivery_id', 'd.id')
        .select('p.id')
        .where('d.workspace_id', '=', ws),
      'part',
    );
    // The same claim written as one raw statement, with its workspace, passes.
    await passes(raw(sql`select delivery_id from engine_job force index (engine_job_claim_idx) where workspace_id = ${ws} order by run_at limit 1 for update skip locked`));
  });

  it('passes a join tied to the workspace, by a join condition or by its own value', async () => {
    const db = app();
    await passes(
      db
        .selectFrom('delivery')
        .innerJoin('part', (join) => join.onRef('part.workspace_id', '=', 'delivery.workspace_id').onRef('part.delivery_id', '=', 'delivery.id'))
        .select(['delivery.id', 'part.seq'])
        .where('delivery.workspace_id', '=', ws),
    );
    // The value may sit on either side of the join.
    await passes(
      db
        .selectFrom('delivery as d')
        .innerJoin('part as p', (join) => join.onRef('p.delivery_id', '=', 'd.id').onRef('d.workspace_id', '=', 'p.workspace_id'))
        .leftJoin('attempt as a', (join) => join.onRef('a.part_id', '=', 'p.id').onRef('a.workspace_id', '=', 'p.workspace_id'))
        .select(['d.id', 'a.outcome'])
        .where('p.workspace_id', '=', ws),
    );
    await passes(
      db
        .selectFrom('delivery')
        .innerJoin('part', (join) => join.onRef('part.delivery_id', '=', 'delivery.id').on('part.workspace_id', '=', ws))
        .select('part.seq')
        .where('delivery.workspace_id', '=', ws),
    );
    await passes(db.selectFrom('delivery').innerJoin('part', 'part.delivery_id', 'delivery.id').select('part.seq').where('delivery.workspace_id', '=', ws).where('part.workspace_id', '=', ws));
    // A table that belongs to no workspace needs nothing.
    await passes(db.selectFrom('notification').innerJoin('user', 'user.id', 'notification.user_id').select('user.email').where('notification.workspace_id', '=', ws));
    // A chain of joins on the workspace with no value anywhere is still open.
    await caught(
      db.selectFrom('delivery').innerJoin('part', (join) => join.onRef('part.workspace_id', '=', 'delivery.workspace_id').onRef('part.delivery_id', '=', 'delivery.id')).select('part.seq'),
      'delivery',
      'SELECT',
    );
  });

  it('the ON of an outer join filters only the joined side (finding WF-6)', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    // Every delivery of every workspace comes back from this one: the ON keeps all left rows.
    const left = await caught(
      db
        .selectFrom('delivery')
        .leftJoin('part', (j) => j.onRef('part.delivery_id', '=', 'delivery.id').on('delivery.workspace_id', '=', ws).on('part.workspace_id', '=', ws))
        .select(['delivery.id', 'delivery.workspace_id']),
      'delivery',
      'SELECT',
    );
    expect(left.violations.map((v) => v.table)).toEqual(['delivery']);
    const right = await caught(
      db
        .selectFrom('part')
        .rightJoin('delivery', (j) => j.onRef('part.delivery_id', '=', 'delivery.id').on('delivery.workspace_id', '=', ws).on('part.workspace_id', '=', ws))
        .select(['delivery.id']),
      'delivery',
      'SELECT',
    );
    expect(right.violations.map((v) => v.table)).toEqual(['delivery']);
    await caught(raw(sql`select d.id from delivery d left join part p on p.delivery_id = d.id and d.workspace_id = ${ws} and p.workspace_id = ${ws}`), 'delivery', 'SELECT');
    // A join on the workspace ties the joined table to the kept one, not the other way round.
    await caught(
      db
        .selectFrom('delivery')
        .leftJoin('part', (j) => j.onRef('part.delivery_id', '=', 'delivery.id').onRef('part.workspace_id', '=', 'delivery.workspace_id').on('part.workspace_id', '=', ws))
        .select('delivery.id'),
      'delivery',
      'SELECT',
    );
    // Correct: the kept side is filtered in WHERE, the joined side in ON (by value or by the kept side's workspace).
    await passes(
      db
        .selectFrom('delivery')
        .leftJoin('part', (j) => j.onRef('part.delivery_id', '=', 'delivery.id').onRef('part.workspace_id', '=', 'delivery.workspace_id'))
        .select('delivery.id')
        .where('delivery.workspace_id', '=', ws),
    );
    await passes(
      db
        .selectFrom('delivery')
        .leftJoin('part', (j) => j.onRef('part.delivery_id', '=', 'delivery.id').on('part.workspace_id', '=', ws))
        .select('delivery.id')
        .where('delivery.workspace_id', '=', ws),
    );
    // A FULL or NATURAL join promises nothing through its condition.
    expect(says('select d.id from delivery d natural join part p where d.workspace_id = ?')).toEqual(['no-filter part']);
  });

  it('checks subqueries, derived tables and CTEs as queries of their own', async () => {
    const db = app();
    // in (subquery)
    await caught(() => db.selectFrom('delivery').select('id').where('workspace_id', '=', ws).where('id', 'in', db.selectFrom('part').select('delivery_id')), 'part', 'SELECT');
    await passes(db.selectFrom('delivery').select('id').where('workspace_id', '=', ws).where('id', 'in', db.selectFrom('part').select('delivery_id').where('workspace_id', '=', ws)));
    // exists (correlated)
    await caught(
      db.selectFrom('delivery').select('id').where('workspace_id', '=', ws).where((eb) => eb.exists(eb.selectFrom('part').select('part.id').whereRef('part.delivery_id', '=', 'delivery.id'))),
      'part',
      'SELECT',
    );
    await passes(
      db
        .selectFrom('delivery')
        .select('id')
        .where('workspace_id', '=', ws)
        .where((eb) => eb.exists(eb.selectFrom('part').select('part.id').whereRef('part.delivery_id', '=', 'delivery.id').whereRef('part.workspace_id', '=', 'delivery.workspace_id'))),
    );
    // a subquery in the select list
    await caught(
      db.selectFrom('delivery').select((eb) => [eb.selectFrom('part').select((p) => p.fn.countAll<number>().as('n')).whereRef('part.delivery_id', '=', 'delivery.id').as('parts')]).where('workspace_id', '=', ws),
      'part',
      'SELECT',
    );
    // a subquery inside an update and a delete
    await caught(
      () => db.updateTable('delivery').set({ state_reason: 'x' }).where('workspace_id', '=', ws).where('id', 'in', db.selectFrom('part').select('delivery_id').where('state', '=', 'failed')),
      'part',
      'SELECT',
    );
    await caught(() => db.deleteFrom('piece_asset').where('workspace_id', '=', ws).where('asset_id', 'in', db.selectFrom('asset').select('id').where('status', '=', 'failed')), 'asset', 'SELECT');
    await caught(db.selectFrom('delivery').select('id').where('workspace_id', '=', ws).where((eb) => eb('id', 'in', eb.selectFrom('part').select('delivery_id'))), 'part', 'SELECT');
    // derived table
    await caught(() => db.selectFrom(db.selectFrom('delivery').select(['id', 'workspace_id']).as('d')).select('d.id'), 'delivery', 'SELECT');
    await passes(db.selectFrom(db.selectFrom('delivery').select(['id', 'workspace_id']).where('workspace_id', '=', ws).as('d')).select('d.id'));
    // a tenant table joined to a filtered derived table by workspace
    await passes(
      db
        .selectFrom(db.selectFrom('delivery').select(['id', 'workspace_id']).where('workspace_id', '=', ws).as('d'))
        .innerJoin('part', (join) => join.onRef('part.workspace_id', '=', 'd.workspace_id').onRef('part.delivery_id', '=', 'd.id'))
        .select('part.seq'),
    );
    // CTE
    await caught(() => db.with('due', (qb) => qb.selectFrom('delivery').select(['id', 'workspace_id'])).selectFrom('due').select('due.id'), 'delivery', 'SELECT');
    await passes(db.with('due', (qb) => qb.selectFrom('delivery').select(['id', 'workspace_id']).where('workspace_id', '=', ws)).selectFrom('due').select('due.id'));
    // INSERT … SELECT: the select is checked, a plain insert is not.
    await caught(
      () => db.insertInto('outbox_cursor').columns(['name', 'last_seq']).expression(db.selectFrom('event').select(['type', 'seq']).where('type', '=', 'no.such')),
      'event',
      'SELECT',
    );
  });

  it('a derived table or CTE counts only when it passes a filtered workspace through (finding WF-7)', async () => {
    const db = app();
    // Built from a table without a workspace, with a column that is merely called workspace_id.
    await caught(
      db
        .selectFrom('delivery')
        .innerJoin(db.selectFrom('user').select(['id', sql<string>`'x'`.as('workspace_id')]).as('u'), (j) => j.onRef('u.workspace_id', '=', 'delivery.workspace_id'))
        .select('delivery.id'),
      'delivery',
      'SELECT',
    );
    await caught(
      db
        .with('u', (qb) => qb.selectFrom('user').select(['id', sql<string>`'x'`.as('workspace_id')]))
        .selectFrom('delivery')
        .innerJoin('u', (j) => j.onRef('u.workspace_id', '=', 'delivery.workspace_id'))
        .select('delivery.id'),
      'delivery',
      'SELECT',
    );
    // The derived table's own tenant table is filtered, but the column it hands out is another one.
    await caught(
      db
        .selectFrom('part')
        .innerJoin(db.selectFrom('delivery').select(['id', 'piece_id as workspace_id']).where('workspace_id', '=', ws).as('d'), (j) => j.onRef('d.workspace_id', '=', 'part.workspace_id'))
        .select('part.id'),
      'part',
      'SELECT',
    );
    // Renamed on the way out: the name used in the join is the one that carries the workspace.
    await passes(
      db
        .selectFrom('part')
        .innerJoin(db.selectFrom('delivery').select(['id', 'workspace_id as w']).where('workspace_id', '=', ws).as('d'), (j) => j.onRef('d.w', '=', 'part.workspace_id'))
        .select('part.id'),
    );
    expect(says('with due as (select id, workspace_id from delivery where workspace_id = ?) select p.id from due join part p on p.workspace_id = due.workspace_id')).toEqual([]);
    expect(says('with due (id, workspace_id) as (select piece_id, id from delivery where workspace_id = ?) select p.id from due join part p on p.workspace_id = due.workspace_id')).toEqual(['no-filter part']);
    expect(says('select p.id from part p join (select workspace_id from delivery where workspace_id = ? union all select id from user) d on d.workspace_id = p.workspace_id')).toEqual(['no-filter part']);
  });

  it('treats the workspace table by its id', async () => {
    const db = app();
    await caught(db.selectFrom('workspace').selectAll(), 'workspace', 'SELECT');
    await caught(db.updateTable('workspace').set({ name: 'x' }).where('name', '=', 'y'), 'workspace', 'UPDATE');
    await passes(db.selectFrom('workspace').selectAll().where('id', '=', ws));
    await passes(db.updateTable('workspace').set({ name: 'x' }).where('id', '=', ws));
    await passes(db.selectFrom('member').innerJoin('workspace', 'workspace.id', 'member.workspace_id').select('workspace.name').where('member.workspace_id', '=', ws));
    await caught(db.selectFrom('member').innerJoin('workspace', 'workspace.id', 'member.workspace_id').select('workspace.name').where('member.user_id', '=', 'u'), 'member', 'SELECT');
  });

  it('leaves tables without a workspace alone, and plain inserts', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    await passes(db.selectFrom('user').selectAll());
    await passes(db.selectFrom('outbox_cursor').selectAll());
    await passes(db.selectFrom('rate_bucket').select('id').where('scope_key', '=', 'x'));
    await passes(db.deleteFrom('rate_usage').where('at', '<', new Date(0)));
    await passes(db.selectFrom('schema_migrations').select('version'));
    await passes(raw(sql`select table_name as name from information_schema.tables where table_schema = database() and table_name = 'delivery'`));
    const a = await createWorkspace(dbs.owner);
    await passes(db.insertInto('piece').values({ workspace_id: a, base_text: 'insert is not checked' }));
    // An upsert on a table without a workspace is the table's own business.
    await passes(db.insertInto('outbox_cursor').values({ name: 'wf-test', last_seq: 1 }).onDuplicateKeyUpdate({ last_seq: 2 }));
  });
});

describe('upserts on tenant tables (finding WF-8)', () => {
  it('refuses ON DUPLICATE KEY UPDATE and REPLACE on a tenant table', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    const a = await createWorkspace(dbs.owner);
    const e = await refused(db.insertInto('campaign').values({ id: randomUUID(), workspace_id: a, name: 'n', name_key: 'n' }).onDuplicateKeyUpdate({ name: 'm' }), 'campaign', 'upsert');
    expect(e.message).toContain('upsertInWorkspace()');
    await refused(db.replaceInto('campaign').values({ id: randomUUID(), workspace_id: a, name: 'n', name_key: 'n' }), 'campaign', 'upsert');
    await refused(raw(sql`insert into engine_timer (workspace_id, delivery_id, kind, run_at) values (${a}, ${randomUUID()}, 'verify', now(3)) on duplicate key update run_at = now(3)`), 'engine_timer', 'upsert');
    await refused(raw(sql`replace into piece (id, workspace_id) values (${randomUUID()}, ${a})`), 'piece', 'upsert');
    expect(says('insert ignore into piece (id, workspace_id) values (?, ?)')).toEqual([]);
    expect(await dbs.owner.selectFrom('campaign').select('id').where('workspace_id', '=', a).execute()).toEqual([]);
  });

  it('upsertInWorkspace() inserts, updates its own row, and never touches another workspace’s', async () => {
    const { dbs, workspaceFilter } = tdb();
    const db = dbs.app;
    const a = await createWorkspace(dbs.owner);
    const b = await createWorkspace(dbs.owner);
    const mine = randomUUID();
    const theirs = randomUUID();
    await dbs.owner.insertInto('campaign').values({ id: theirs, workspace_id: b, name: 'Theirs', name_key: 'theirs' }).execute();

    expect(await upsertInWorkspace(db, 'campaign', { values: { id: mine, workspace_id: a, name: 'Launch', name_key: 'launch' }, key: ['id'], update: { name: 'Launch' } })).toBe('inserted');
    expect(await upsertInWorkspace(db, 'campaign', { values: { id: mine, workspace_id: a, name: 'Launch 2', name_key: 'launch' }, key: ['id'], update: { name: 'Launch 2' } })).toBe('updated');
    // The same values again: still "updated" (rows matched, not rows changed).
    expect(await upsertInWorkspace(db, 'campaign', { values: { id: mine, workspace_id: a, name: 'Launch 2', name_key: 'launch' }, key: ['id'], update: { name: 'Launch 2' } })).toBe('updated');
    // An empty update leaves the row as it is.
    expect(await upsertInWorkspace(db, 'campaign', { values: { id: mine, workspace_id: a, name: 'ignored', name_key: 'launch' }, key: ['id'], update: {} })).toBe('updated');
    expect(await dbs.owner.selectFrom('campaign').select(['workspace_id', 'name']).where('id', '=', mine).execute()).toEqual([{ workspace_id: a, name: 'Launch 2' }]);

    // Workspace A names the id of workspace B's campaign: the attack of the finding.
    const stolen = await upsertInWorkspace(db, 'campaign', { values: { id: theirs, workspace_id: a, name: 'stolen', name_key: 'stolen' }, key: ['id'], update: { name: 'stolen' } }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(stolen).toBeInstanceOf(UpsertConflictError);
    expect((stolen as UpsertConflictError).constraint).toBe('PRIMARY');
    expect((stolen as UpsertConflictError).message).not.toContain(theirs);
    expect(await dbs.owner.selectFrom('campaign').select(['workspace_id', 'name']).where('id', '=', theirs).execute()).toEqual([{ workspace_id: b, name: 'Theirs' }]);

    // Inside a transaction the refused insert does not end the transaction.
    await db.transaction().execute(async (trx) => {
      expect(await upsertInWorkspace(trx, 'campaign', { values: { id: mine, workspace_id: a, name: 'In trx', name_key: 'launch' }, key: ['id'], update: { name: 'In trx' } })).toBe('updated');
      await trx.insertInto('piece').values({ workspace_id: a, base_text: 'after the upsert' }).execute();
    });
    expect((await dbs.owner.selectFrom('piece').select('id').where('workspace_id', '=', a).execute()).length).toBe(1);

    // Its arguments are checked before anything is sent.
    await expect(upsertInWorkspace(db, 'campaign', { values: { id: mine, workspace_id: 'not-a-uuid', name: 'x', name_key: 'x' }, key: ['id'], update: {} })).rejects.toThrow(/workspace_id must be a uuid/);
    await expect(upsertInWorkspace(db, 'campaign', { values: { id: mine, workspace_id: a, name: 'x', name_key: 'x' }, key: [], update: {} })).rejects.toThrow(/name the key columns/);
    await expect(upsertInWorkspace(db, 'campaign', { values: { id: mine, workspace_id: a, name: 'x', name_key: 'x' }, key: ['id'], update: { workspace_id: b } })).rejects.toThrow(/never changes its workspace/);
    expect(workspaceFilter.violations).toEqual([]);
  });
});

describe('raw sql templates', () => {
  it('catches a missing filter in a raw select, update and delete', async () => {
    const db = app();
    const select = await caught(raw(sql`select count(*) as n from delivery where state = ${'scheduled'}`), 'delivery', 'SELECT');
    expect(select.message).toContain('select count(*) as n from delivery where state = ?');
    await caught(raw(sql`select d.id from delivery d join part p on p.delivery_id = d.id where d.workspace_id = ${ws}`), 'part', 'SELECT');
    await caught(raw(sql`select id from ${sql.table('attempt')} where outcome = 'unknown' for update skip locked`), 'attempt', 'SELECT');
    await caught(raw(sql`update engine_timer set run_at = now(3) where run_at < now(3)`), 'engine_timer', 'UPDATE');
    // The SET list is not a condition.
    await caught(raw(sql`update piece set workspace_id = ${ws} where id = ${randomUUID()}`), 'piece', 'UPDATE');
    await caught(raw(sql`delete from notification where read_at is not null`), 'notification', 'DELETE');
    // With two tenant tables an unqualified workspace_id says nothing about which one.
    const both = await caught(raw(sql`select 1 from delivery d join part p on p.delivery_id = d.id where workspace_id = ${ws}`), 'part', 'SELECT');
    expect(both.violations.map((v) => v.table).sort()).toEqual(['delivery', 'part']);
    // A subquery written by hand is a query of its own.
    await caught(raw(sql`select id from delivery where workspace_id = ${ws} and id in (select delivery_id from part where state = 'failed')`), 'part', 'SELECT');
    await caught(raw(sql`select (select count(*) from part where part.delivery_id = d.id) as n from delivery d where d.workspace_id = ${ws}`), 'part', 'SELECT');
    // A raw fragment inside a built query is read as well.
    await caught(db.selectFrom('delivery').select(sql<number>`(select count(*) from part where part.delivery_id = delivery.id)`.as('n')).where('workspace_id', '=', ws), 'part', 'SELECT');
  });

  it('a condition counts only where it always applies (finding WF-1)', async () => {
    const { dbs } = tdb();
    const a = await createWorkspace(dbs.owner);
    const b = await createWorkspace(dbs.owner);
    await dbs.owner.insertInto('piece').values([{ workspace_id: a, base_text: 'a' }, { workspace_id: b, base_text: 'b' }]).execute();
    const mustCatch: ReturnType<typeof sql>[] = [
      sql`select id from piece where workspace_id = ${a} or base_text = ${'b'}`,
      // The classic precedence slip: AND binds tighter than OR.
      sql`select id from piece where workspace_id = ${a} and base_text = 'a' or base_text = 'b'`,
      sql`delete from piece where workspace_id = ${a} or 1 = 1`,
      sql`select id from piece where workspace_id = ${a} || 1 = 1`,
      sql`select id from piece where workspace_id = ${a} xor base_text = 'b'`,
      sql`select id from piece where not (workspace_id = ${a})`,
      sql`select id from piece where not workspace_id = ${a}`,
      sql`select id from piece where ! (workspace_id = ${a})`,
      sql`select id, workspace_id = ${a} as mine from piece`,
      sql`select id from piece order by workspace_id = ${a} desc`,
      sql`select id from piece group by id having max(workspace_id) = ${a}`,
      sql`select id from piece where if(workspace_id = ${a}, 1, 1)`,
      sql`select id from piece where case when workspace_id = ${a} then 1 else 1 end`,
      sql`select id from piece where coalesce(workspace_id = ${a}, 1)`,
      sql`select id from piece where (workspace_id = ${a}) is not null`,
      sql`select id from piece where workspace_id = ${a} is not false or 1`,
      sql`select id from piece where workspace_id >= ${a}`,
      sql`select id from piece where workspace_id like ${'%'}`,
      sql`select id from piece where workspace_id not in (${a})`,
      sql`select id from piece where workspace_id between ${a} and ${b}`,
      sql`update piece set base_text = 'x' where workspace_id = ${a} or base_text = 'b'`,
    ];
    for (const statement of mustCatch) {
      const compiled = statement.compile(dbs.app).sql;
      await refused(raw(statement), 'piece').catch((e: unknown) => {
        throw new Error(`not refused: ${compiled}`, { cause: e });
      });
    }
    // Nothing was read or changed across the workspace line.
    expect((await dbs.owner.selectFrom('piece').select('base_text').where('workspace_id', 'in', [a, b]).orderBy('base_text').execute()).map((r) => r.base_text)).toEqual(['a', 'b']);
    // The same conditions written so that the workspace always applies pass.
    await passes(raw(sql`select id from piece where workspace_id = ${a} and (base_text = 'a' or base_text = 'b')`));
    await passes(raw(sql`select id from piece where (workspace_id = ${a} and base_text = 'a') or (workspace_id = ${a} and base_text = 'b')`));
    await passes(raw(sql`select id from piece where ((workspace_id = ${a})) and not (base_text = 'b')`));
    await passes(raw(sql`select id from piece where base_text between 'a' and 'b' and workspace_id = ${a}`));
  });

  it('a value is a parameter or a literal, never a column or an expression (finding WF-4)', () => {
    expect(says('select id from delivery where workspace_id = (workspace_id)')).toEqual(['no-filter delivery']);
    expect(says('select id from delivery where workspace_id in (workspace_id)')).toEqual(['no-filter delivery']);
    expect(says('select id from delivery where workspace_id = delivery.workspace_id')).toEqual(['no-filter delivery']);
    expect(says('select id from delivery d where d.workspace_id in (select d2.workspace_id from delivery d2 where d2.workspace_id = d.workspace_id)')).toEqual(['no-filter delivery']);
    expect(says('select id from delivery where workspace_id = lower(workspace_id)')).toEqual(['no-filter delivery']);
    expect(says('select id from delivery where workspace_id = concat(?, workspace_id)')).toEqual(['no-filter delivery']);
    expect(says('select id from delivery where workspace_id = ? + 0')).toEqual(['no-filter delivery']);
    expect(says('select id from delivery where workspace_id = ifnull(?, workspace_id)')).toEqual(['no-filter delivery']);
    expect(says('select id from delivery where workspace_id = ?')).toEqual([]);
    expect(says("select id from delivery where workspace_id = 'ws-1'")).toEqual([]);
    expect(says('select id from delivery where ? = workspace_id')).toEqual([]);
    expect(says('select id from delivery where workspace_id = @ws')).toEqual([]);
    expect(says('select id from delivery where workspace_id in (?, ?, ?)')).toEqual([]);
  });

  it('finds a tenant table wherever the statement reaches it (finding WF-9)', async () => {
    const mustCatch: [ReturnType<typeof sql>, string, WorkspaceFilterProblem][] = [
      [sql`select d.id from part p straight_join delivery d on d.id = p.delivery_id where p.workspace_id = ${ws}`, 'delivery', 'no-filter'],
      [sql`select id from (delivery)`, 'delivery', 'no-filter'],
      [sql`select id from (delivery d join part p on p.delivery_id = d.id) where d.workspace_id = ${ws}`, 'part', 'no-filter'],
      [sql`set @n = (select count(*) from delivery)`, 'delivery', 'no-filter'],
      [sql`do (select count(*) from delivery)`, 'delivery', 'no-filter'],
      [sql`create temporary table scratch_x as select * from delivery`, 'delivery', 'no-filter'],
      [sql`explain select * from delivery`, 'delivery', 'no-filter'],
      [sql`analyze select * from delivery`, 'delivery', 'no-filter'],
      [sql`prepare s from 'select * from delivery'`, '(unknown)', 'dynamic'],
      [sql`execute immediate 'select * from delivery'`, '(unknown)', 'dynamic'],
      [sql`handler delivery open`, '(unknown)', 'dynamic'],
      // Two interpolations back to back are the driver's identifier placeholder: the table is in a bound value.
      [sql`select * from ${'delivery'}${'x'}`, '(unknown)', 'dynamic'],
      [sql`table delivery`, 'delivery', 'unreadable'],
      [sql`truncate table delivery`, 'delivery', 'unreadable'],
    ];
    for (const [statement, table, problem] of mustCatch) {
      const compiled = statement.compile(app()).sql;
      await refused(raw(statement), table, problem).catch((e: unknown) => {
        throw new Error(`not refused: ${compiled}`, { cause: e });
      });
    }
    // Nothing above reached the server.
    expect(await sql<{ n: number }>`select count(*) as n from information_schema.tables where table_schema = database() and table_name = 'scratch_x'`.execute(tdb().dbs.owner).then((r) => Number(r.rows[0]?.n))).toBe(0);
    // More statements than one in a text, an executable comment, a broken quote: refused when they name a tenant table.
    expect(says('select 1; delete from delivery')).toEqual(['unreadable delivery']);
    expect(says('select 1 /*! union select id from delivery */')).toEqual(['unreadable delivery']);
    expect(says("select 'x from delivery")).toEqual(['unreadable delivery']);
    expect(says('alter table delivery drop foreign key delivery_piece_fk')).toEqual(['unreadable delivery']);
    expect(says('lock tables delivery write')).toEqual(['unreadable delivery']);
    expect(says('select * from ?? where id = ?')).toEqual(['dynamic (unknown)']);
    expect(says('select ?? from delivery where workspace_id = ?')).toEqual(['dynamic (unknown)']);
    // With the workspace named, the same shapes pass.
    expect(says('select d.id from part p straight_join delivery d on d.id = p.delivery_id and d.workspace_id = p.workspace_id where p.workspace_id = ?')).toEqual([]);
    expect(says('set @n = (select count(*) from delivery where workspace_id = ?)')).toEqual([]);
    expect(says('explain select * from delivery where workspace_id = ?')).toEqual([]);
    expect(says('describe delivery')).toEqual([]);
    expect(says('show create table delivery')).toEqual([]);
  });

  it('passes correct raw statements, also the shapes the first version refused (finding WF-11)', async () => {
    const db = app();
    await passes(raw(sql`select count(*) as n from delivery where workspace_id = ${ws} and state = ${'scheduled'}`));
    await passes(raw(sql`select count(*) as n from ${sql.table('delivery')} where ${sql.ref('workspace_id')} = ${ws}`));
    await passes(raw(sql`select d.id from delivery d join part p on p.workspace_id = d.workspace_id and p.delivery_id = d.id where d.workspace_id = ${ws}`));
    await passes(raw(sql`select d.id from delivery as d left join part as p on p.delivery_id = d.id and p.workspace_id = ${ws} where ${ws} = d.workspace_id`));
    await passes(raw(sql`update engine_timer set run_at = now(3) where workspace_id = ${ws} and run_at < now(3)`));
    await passes(raw(sql`delete from notification where workspace_id in (${ws}, ${other}) and read_at is not null`));
    await passes(raw(sql`select id from delivery where workspace_id = ${ws} and id in (select delivery_id from part where workspace_id = ${ws} and state = 'failed')`));
    await passes(raw(sql`select (select count(*) from part where part.workspace_id = d.workspace_id and part.delivery_id = d.id) as n from delivery d where d.workspace_id = ${ws}`));
    await passes(raw(sql`select name from workspace where id = ${ws}`));
    await passes(raw(sql`select exists (select 1 from workspace where id = ${ws}) as a, exists (select 1 from workspace where id = ${other}) as b`));
    await passes(raw(sql`select now(3) as now`));
    await passes(raw(sql`set @cloudy_probe = 1`));
    // A table name inside a string or a comment is not a table.
    await passes(raw(sql`select 'select * from delivery' as text /* from attempt */`));
    await passes(db.selectFrom('delivery').select(sql<number>`(select count(*) from part where part.workspace_id = delivery.workspace_id and part.delivery_id = delivery.id)`.as('n')).where('workspace_id', '=', ws));
    // WF-11: a union whose arms are each filtered, a locking read of the workspace row, a row comparison, USING.
    await passes(raw(sql`select id from delivery where workspace_id = ${ws} union all select id from part where workspace_id = ${ws}`));
    await passes(raw(sql`select name from workspace where id = ${ws} for update nowait`));
    await passes(raw(sql`select name from workspace where id = ${ws} for update skip locked`));
    await passes(raw(sql`select id from delivery where workspace_id = ${ws} lock in share mode`));
    await passes(raw(sql`select id from delivery where (workspace_id, id) in ((${ws}, ${randomUUID()}))`));
    await passes(raw(sql`select id from delivery where (workspace_id, id) = (${ws}, ${randomUUID()})`));
    await passes(raw(sql`select p.id from delivery d join part p using (workspace_id) where d.workspace_id = ${ws}`));
    // …and each of them still needs the workspace.
    await caught(raw(sql`select id from delivery where workspace_id = ${ws} union all select id from part`), 'part', 'SELECT');
    await caught(raw(sql`select name from workspace for update nowait`), 'workspace', 'SELECT');
    await caught(raw(sql`select id from delivery where (piece_id, id) in ((${ws}, ${randomUUID()}))`), 'delivery', 'SELECT');
    await caught(raw(sql`select id from delivery where (workspace_id, id) in ((workspace_id, ${randomUUID()}))`), 'delivery', 'SELECT');
    await caught(raw(sql`select p.id from delivery d join part p using (delivery_id) where d.workspace_id = ${ws}`), 'part', 'SELECT');
    await caught(raw(sql`select p.id from delivery d join part p using (workspace_id)`), 'part', 'SELECT');
  });

  it('the text check, case by case', () => {
    const bad = (text: string): string[] => checkSqlText(text, 'cloudy').map((v) => `${v.statement} ${v.table}`);
    expect(bad('SELECT * FROM `delivery`')).toEqual(['select delivery']);
    expect(bad('select * from delivery where workspace_id = ?')).toEqual([]);
    expect(bad('select * from delivery where WORKSPACE_ID IN (?, ?)')).toEqual([]);
    expect(bad("select * from delivery where note = 'workspace_id = 1'")).toEqual(['select delivery']);
    expect(bad('select * from delivery -- where workspace_id = ?\n where id = ?')).toEqual(['select delivery']);
    expect(bad('select * from delivery where workspace_id is not null')).toEqual(['select delivery']);
    expect(bad('select * from delivery where workspace_id <> ?')).toEqual(['select delivery']);
    expect(bad('select * from cloudy.delivery')).toEqual(['select delivery']);
    expect(bad('select * from CLOUDY.DELIVERY where workspace_id = ?')).toEqual([]);
    expect(bad('select * from elsewhere.delivery')).toEqual([]);
    expect(bad('select * from delivery, part where delivery.workspace_id = ? and part.delivery_id = delivery.id')).toEqual(['select part']);
    expect(bad('select * from delivery, part where delivery.workspace_id = ? and part.workspace_id = delivery.workspace_id')).toEqual([]);
    expect(bad('delete from attempt where id = ?')).toEqual(['delete attempt']);
    expect(bad('delete p from part p join delivery d on d.id = p.delivery_id where d.workspace_id = ?')).toEqual(['delete part']);
    expect(bad('delete p from part p join delivery d on d.id = p.delivery_id and d.workspace_id = p.workspace_id where d.workspace_id = ?')).toEqual([]);
    expect(bad('update delivery set state = ? where id = ?')).toEqual(['update delivery']);
    expect(bad('update delivery d join part p on p.workspace_id = d.workspace_id set d.state = ? where d.workspace_id = ?')).toEqual([]);
    expect(bad('insert into attempt (workspace_id, part_id) values (?, ?)')).toEqual([]);
    expect(bad('insert into rate_usage (scope_key, at) select id, now(3) from channel')).toEqual(['select channel']);
    expect(bad('select * from engine_job force index (engine_job_claim_idx) where claimed_at is null order by run_at limit 1 for update skip locked')).toEqual(['select engine_job']);
    expect(bad('with due as (select id from delivery) select id from due')).toEqual(['select delivery']);
    expect(bad('select 1')).toEqual([]);
    expect(bad('begin')).toEqual([]);
    expect(bad('set transaction isolation level serializable')).toEqual([]);
    expect(bad('savepoint delivery')).toEqual([]);
  });
});

describe('statements that never meet the query compiler (finding WF-5)', () => {
  it('are read all the same: CompiledQuery.raw, another handle’s compiled query, withoutPlugins, a dedicated connection, a stream', async () => {
    const { dbs } = tdb();
    const db = dbs.app;
    await refused(() => db.executeQuery(CompiledQuery.raw('select id, workspace_id from delivery', [])), 'delivery');
    await refused(() => db.executeQuery(dbs.owner.selectFrom('delivery').select('id').compile()), 'delivery');
    await refused(db.withoutPlugins().selectFrom('delivery').selectAll(), 'delivery');
    await refused(() => db.transaction().execute((trx) => trx.executeQuery(CompiledQuery.raw('delete from part', []))), 'part');
    await refused(() => db.connection().execute((conn) => conn.executeQuery(CompiledQuery.raw('update part set permalink = ?', ['x']))), 'part');
    const dedicated = await databaseInfoOf(db).openDedicated();
    try {
      await refused(() => dedicated.run('select id from delivery'), 'delivery');
      expect((await dedicated.run('select id from delivery where workspace_id = ?', [ws])).rows).toEqual([]);
    } finally {
      await dedicated.close();
    }
    await refused(async () => {
      for await (const row of db.selectFrom('delivery').select('id').stream()) expect(row).toBeUndefined();
    }, 'delivery');
    // The same routes with the workspace named go through.
    expect((await db.executeQuery(CompiledQuery.raw('select id from delivery where workspace_id = ?', [ws]))).rows).toEqual([]);
    expect(await db.withoutPlugins().selectFrom('delivery').select('id').where('workspace_id', '=', ws).execute()).toEqual([]);
  });
});

describe('the allow-list and the switch', () => {
  const sweep = { reason: 'test: the sweeper looks for stale jobs of every workspace', tables: ['engine_job'] as const };

  it('acrossWorkspaces({ reason, tables }, …) lets one statement through and records it', async () => {
    const { dbs, workspaceFilter } = tdb();
    const rows = await acrossWorkspaces(sweep, () => dbs.app.selectFrom('engine_job').select('delivery_id').where('stale_at', '<', new Date()).execute());
    expect(rows).toEqual([]);
    expect(workspaceFilter.violations).toEqual([]);
    expect(workspaceFilter.allowed).toHaveLength(1);
    expect(workspaceFilter.allowed[0]).toMatchObject({ reason: sweep.reason, table: 'engine_job', statement: 'select', problem: 'no-filter' });
    expect(workspaceFilter.allowed[0]?.sql).toContain('from `engine_job`');
    // It holds across awaits and inside a transaction.
    await acrossWorkspaces({ reason: 'test: counts timers', tables: ['engine_timer'] }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      await dbs.app.transaction().execute((trx) => sql`select count(*) as n from engine_timer`.execute(trx));
    });
    // Nothing after the call is covered.
    await caught(dbs.app.selectFrom('engine_job').select('delivery_id'), 'engine_job', 'SELECT');
    // A reason and tables are required.
    expect(() => acrossWorkspaces({ reason: '  ', tables: ['engine_job'] }, async () => 1)).toThrow(/say why/);
    expect(() => acrossWorkspaces({ reason: 'test: x', tables: [] }, async () => 1)).toThrow(/name the tables/);
    expect(() => acrossWorkspaces({ reason: 'test: x', tables: ['engine_job'], statements: 0 }, async () => 1)).toThrow(/statements/);
    // A correct query inside the call is not an exemption and does not use it up.
    workspaceFilter.reset();
    await acrossWorkspaces(sweep, async () => {
      await dbs.app.selectFrom('engine_job').select('delivery_id').where('workspace_id', '=', ws).execute();
      await dbs.app.selectFrom('engine_job').select('delivery_id').execute();
    });
    expect(workspaceFilter.allowed).toHaveLength(1);
  });

  it('covers one statement, on the tables it names, and nothing that starts later (finding WF-10)', async () => {
    const { dbs, workspaceFilter } = tdb();
    const db = dbs.app;
    // One call around a whole function: only its first unfiltered statement is let through.
    const seen: string[] = [];
    await acrossWorkspaces(sweep, async () => {
      await db.selectFrom('engine_job').select('delivery_id').execute();
      const second = await refused(db.selectFrom('engine_job').select('delivery_id').where('stale_at', '<', new Date()), 'engine_job');
      seen.push(second.message);
    });
    expect(seen[0]).toContain('covers 1 statement(s) and has let 1 through already');
    // Another table than the ones named.
    await acrossWorkspaces(sweep, async () => {
      const e = await refused(db.deleteFrom('engine_timer').where('kind', '=', 'verify'), 'engine_timer');
      expect(e.message).toContain('covers only engine_job: not engine_timer');
      const mixed = await refused(raw(sql`select j.delivery_id from engine_job j join delivery d on d.id = j.delivery_id`), 'delivery');
      expect(mixed.message).toContain('not delivery');
      // The refused statements did not use the exemption up.
      await db.selectFrom('engine_job').select('delivery_id').execute();
    });
    // An upsert or an unreadable statement is never covered.
    await acrossWorkspaces({ reason: 'test: upsert', tables: ['campaign'] }, async () => {
      await refused(db.insertInto('campaign').values({ id: randomUUID(), workspace_id: ws, name: 'n', name_key: 'n' }).onDuplicateKeyUpdate({ name: 'm' }), 'campaign', 'upsert');
      await refused(raw(sql`prepare s from 'select 1'`), '(unknown)', 'dynamic');
    });
    // `statements` widens it to that many, no more.
    await acrossWorkspaces({ ...sweep, statements: 2 }, async () => {
      await db.selectFrom('engine_job').select('delivery_id').execute();
      await db.selectFrom('engine_job').select('token').execute();
      await refused(db.selectFrom('engine_job').select('phase'), 'engine_job');
    });
    // A timer started inside the call runs after it returned: it finds the exemption spent.
    let late: unknown = 'not run';
    let done!: () => void;
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    await acrossWorkspaces(sweep, async () => {
      setTimeout(() => {
        db.deleteFrom('engine_job')
          .where('stale_at', '<', new Date(0))
          .execute()
          .then(
            () => (late = 'ran'),
            (e: unknown) => (late = e),
          )
          .finally(done);
      }, 30);
      await db.selectFrom('engine_job').select('delivery_id').execute();
    });
    await finished;
    expect(late).toBeInstanceOf(WorkspaceFilterError);
    // A reason that is neither a test's own nor on the list in cross-workspace-allowed.ts is refused.
    await acrossWorkspaces({ reason: 'the sweeper looks for stale jobs', tables: ['engine_job'] }, async () => {
      const e = await refused(db.selectFrom('engine_job').select('delivery_id'), 'engine_job');
      expect(e.message).toContain('not listed with these tables in test/helpers/cross-workspace-allowed.ts');
    });
    // A listed reason with other tables than the listed ones is refused too.
    await acrossWorkspaces({ reason: 'doctor on the command line: counts the YouTube app credentials of the whole install (one owner)', tables: ['app_credential', 'credential'] }, async () => {
      await refused(db.selectFrom('credential').select('id'), 'credential');
    });
    workspaceFilter.reset();
  });

  it('still fails the test when the code under test swallowed the error', async () => {
    const { dbs, workspaceFilter } = tdb();
    const swallowed = await dbs.app
      .selectFrom('delivery')
      .select('id')
      .execute()
      .catch(() => 'the app caught it and carried on');
    expect(swallowed).toBe('the app caught it and carried on');
    // This is what the after-each hook of useTestDatabase() calls.
    expect(() => workspaceFilter.assertClean()).toThrow(WorkspaceFilterError);
    // Reported once.
    expect(() => workspaceFilter.assertClean()).not.toThrow();
  });

  it('does not check the test’s own handle, dbs.owner', async () => {
    const { dbs, workspaceFilter } = tdb();
    await dbs.owner.selectFrom('delivery').select('id').execute();
    await sql`select count(*) as n from attempt`.execute(dbs.owner);
    expect(workspaceFilter.violations).toEqual([]);
    // The app's two names are one handle, as in production; the test's own handle is another pool.
    expect(dbs.app).toBe(dbs.worker);
    expect(dbs.owner).not.toBe(dbs.app);
    const ids = await Promise.all([dbs.owner, dbs.app].map((db) => sql<{ db: string; u: string }>`select database() as db, current_user() as u`.execute(db)));
    expect(ids[0]?.rows).toEqual(ids[1]?.rows);
  });

  it('can be switched off for one test database, and is on by default', async () => {
    const { dbs, workspaceFilter } = tdb();
    expect(workspaceFilter.enabled).toBe(true);
    workspaceFilter.enabled = false;
    try {
      await dbs.app.selectFrom('delivery').select('id').execute();
      expect(workspaceFilter.violations).toEqual([]);
    } finally {
      workspaceFilter.enabled = true;
    }
    const off = await createTestDatabase({ workspaceFilter: false });
    try {
      expect(off.workspaceFilter.enabled).toBe(false);
      await off.dbs.app.selectFrom('delivery').select('id').execute();
      await sql`delete from notification`.execute(off.dbs.worker);
      expect(off.workspaceFilter.violations).toEqual([]);
    } finally {
      await off.drop();
    }
  });

  it('knows exactly the tables that have a workspace_id column', async () => {
    const rows = await sql<{ name: string }>`select table_name as name from information_schema.columns where table_schema = database() and column_name = 'workspace_id' order by table_name`.execute(tdb().dbs.owner);
    expect(rows.rows.map((r) => r.name)).toEqual([...TENANT_TABLES].sort());
  });
});
