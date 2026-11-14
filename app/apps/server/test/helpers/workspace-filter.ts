/**
 * The proof that replaces row-level security (test only).
 *
 * On Postgres the database hid other workspaces' rows from the app. MariaDB has no such thing:
 * tenancy is the `workspace_id` condition in every statement. This check reads **the text of
 * every statement on its way to the server** (test/helpers/db.ts installs it as the pool's
 * `beforeQuery` hook on the handles the app uses, `dbs.app` and `dbs.worker`) and refuses, and
 * fails the test for, a statement that touches a tenant table without a `workspace_id`
 * condition on that table. The whole suite thereby proves the rule "every statement carries its
 * own workspace filter" for every code path it exercises.
 *
 * It sits below Kysely on purpose: a query built with the query builder, a raw `sql` template, a
 * `CompiledQuery.raw`, a query compiled on another handle, a handle stripped of its plugins and
 * a dedicated connection opened from the handle all end up as text on a connection, and all are
 * read by the same rules. (There is one engine, the reader of SQL text below; nothing is decided
 * on Kysely's node tree.)
 *
 * What counts as a condition for a tenant table in a SELECT, UPDATE or DELETE:
 *
 * - `workspace_id = <value>`, `workspace_id in (<values>)`, or the same inside a row comparison
 *   `(workspace_id, id) = (?, ?)` / `in ((?, ?), …)`, in WHERE or in a join's ON, as a condition
 *   that always applies: joined with AND at the top of the clause. Under OR it counts only when
 *   every branch has it. Under NOT, inside a function, a CASE, the select list, ORDER BY or SET
 *   it does not count. A value is a bound parameter, a literal or a user variable; never a
 *   column, an expression or a subquery (comparing the column with itself filters nothing).
 * - or `a.workspace_id = b.workspace_id` to a table that has one (a join on the workspace), to a
 *   table of the enclosing query (a correlated subquery), or to a derived table or CTE whose own
 *   query passes a filtered table's workspace_id through under that name.
 * - In the ON of a LEFT JOIN only what it says about the joined (right) table counts, and a join
 *   on the workspace ties the joined table to the left one, not the other way round: an outer
 *   join keeps every row of the other side. RIGHT JOIN is the mirror.
 * - for the `workspace` table itself, the same on its `id`.
 *
 * A join through another key alone (`part.delivery_id = delivery.id`) is not enough: each tenant
 * table needs the workspace in its own condition. Subqueries, derived tables, CTEs and the arms
 * of a UNION are queries of their own. With more than one tenant table in a query, qualify
 * `workspace_id` with the table or alias.
 *
 * INSERT: a plain insert names its workspace as a value, and the composite foreign keys refuse a
 * row that points into another workspace; an INSERT … SELECT has its SELECT checked. But
 * **INSERT … ON DUPLICATE KEY UPDATE and REPLACE on a tenant table are refused**: when the new
 * row collides on a unique key (most do not start with workspace_id) they change or delete the
 * row that holds it, also another workspace's, and no foreign key is asked. Use
 * `upsertInWorkspace()` from src/db/index.ts.
 *
 * Anything the reader does not understand is refused when it names a tenant table (a table in a
 * position it cannot place, DDL, TRUNCATE), and PREPARE / EXECUTE / HANDLER / CALL and the driver's
 * identifier placeholder `??` always are: what cannot be read cannot be proven.
 *
 * The allow-list: a deliberate statement over all workspaces (the engine's dispatcher and
 * sweeper, finding a user's workspace at sign-in) is wrapped in
 * `acrossWorkspaces({ reason, tables }, () => …)` from src/db/index.ts. That lets through one
 * statement (or `statements` of them), and only for the tables it names; the next statement is
 * checked again. Every such call in src/ is listed with its reason and tables in
 * ./cross-workspace-allowed.ts: a test compares the list with the source, and at run time an
 * exemption whose reason is not on the list is refused (tests' own reasons start with `test:`).
 *
 * `dbs.owner` in a test database is a second, small pool without the check: the test's own
 * handle for setting rows up and looking at them across workspaces. Code under test never has it.
 */
import { crossWorkspaceScan } from '../../src/db/index';
import { TENANT_TABLES } from '../../src/db/types';
import { CROSS_WORKSPACE_ALLOWED } from './cross-workspace-allowed';

export type FilteredStatement = 'select' | 'update' | 'delete' | 'insert' | 'replace' | 'other';

export type WorkspaceFilterProblem =
  /** A tenant table is read or changed without a workspace condition. */
  | 'no-filter'
  /** INSERT … ON DUPLICATE KEY UPDATE or REPLACE on a tenant table. */
  | 'upsert'
  /** The statement names a tenant table where the check cannot read it. */
  | 'unreadable'
  /** PREPARE, EXECUTE, HANDLER, CALL, an identifier placeholder (`??`): SQL the check cannot see. */
  | 'dynamic';

export interface WorkspaceFilterViolation {
  statement: FilteredStatement;
  /** The tenant table concerned. */
  table: string;
  /** The name it has in the statement (its alias, or the table name). */
  alias: string;
  problem: WorkspaceFilterProblem;
  sql: string;
}

export interface AllowedCrossWorkspaceQuery extends WorkspaceFilterViolation {
  /** The reason given to `acrossWorkspaces()`. */
  reason: string;
}

function describe(v: WorkspaceFilterViolation): string {
  const as = v.alias !== v.table ? ` (as ${v.alias})` : '';
  switch (v.problem) {
    case 'no-filter':
      return (
        `workspace filter missing: this ${v.statement.toUpperCase()} touches the tenant table "${v.table}"${as}` +
        ` without a ${v.table === 'workspace' ? 'condition on its id' : 'workspace_id condition on that table'}.`
      );
    case 'upsert':
      return (
        `unsafe upsert: this ${v.statement === 'replace' ? 'REPLACE' : 'INSERT … ON DUPLICATE KEY UPDATE'} on the tenant table "${v.table}" changes whichever row holds the key, ` +
        'also another workspace’s (no foreign key is asked). Use upsertInWorkspace() from src/db/index.ts.'
      );
    case 'dynamic':
      return 'unreadable statement: PREPARE, EXECUTE, HANDLER, CALL and an identifier placeholder (`??`, also two interpolations back to back in a raw template) run SQL the workspace-filter check cannot see. Write the statement itself.';
    case 'unreadable':
      return (
        `unreadable statement: it names the tenant table "${v.table}" where the workspace-filter check cannot read it ` +
        '(not a plain SELECT, UPDATE, DELETE or INSERT the check understands). Write it with the query builder or as a plain statement.'
      );
  }
}

export class WorkspaceFilterError extends Error {
  constructor(
    readonly violations: WorkspaceFilterViolation[],
    note = '',
  ) {
    super(
      violations.map((v) => `${describe(v)}\n  SQL: ${v.sql}`).join('\n') +
        (note ? `\n${note}` : '') +
        '\nMariaDB has no row-level security: add the workspace to the statement (each tenant table needs its own condition, or a join on workspace_id to one that has it). ' +
        'For a deliberate statement over all workspaces, wrap that one statement in acrossWorkspaces({ reason, tables }, …) and list it in test/helpers/cross-workspace-allowed.ts.',
    );
    this.name = 'WorkspaceFilterError';
  }
}

export interface WorkspaceFilter {
  /** The pool's `beforeQuery` hook: reads one statement, throws WorkspaceFilterError to refuse it. */
  readonly beforeQuery: (sql: string) => void;
  /** Switch the check off (or on again) for this test database. */
  enabled: boolean;
  /** Violations seen since the last `reset()` / `assertClean()`, also the ones a caller swallowed. */
  readonly violations: WorkspaceFilterViolation[];
  /** Statements let through because they ran inside `acrossWorkspaces()`. */
  readonly allowed: AllowedCrossWorkspaceQuery[];
  /** Throws a WorkspaceFilterError if a violation was recorded, then forgets them. */
  assertClean(): void;
  reset(): void;
}

/** Table -> the column that names the workspace. */
const KEY_COLUMN: ReadonlyMap<string, string> = new Map<string, string>([...TENANT_TABLES.map((t): [string, string] => [t, 'workspace_id']), ['workspace', 'id']]);

// ------------------------------------------------------------------------------------------------
// Reading SQL text: tokens
// ------------------------------------------------------------------------------------------------

interface Word {
  t: 'w';
  /** Lower case. */
  v: string;
  /** Written in backticks: an identifier, never a keyword. */
  q: boolean;
  /** The reader placed it: a table it checked, an alias, a name in a clause it understands. */
  used?: boolean;
}
interface Group {
  t: 'g' | 'case';
  items: Tok[];
}
type Tok = Word | Group | { t: 'str' | 'num' | 'param' | 'var' | 'sys' } | { t: 'p'; v: string };

/** The reader gave up on this statement. */
class Unreadable extends Error {}

const WORD_START = /[A-Za-z_$\u0080-￿]/;
const WORD_PART = /[A-Za-z0-9_$\u0080-￿]/;
const OPERATORS = ['<=>', '->>', '<>', '!=', '<=', '>=', ':=', '||', '&&', '->', '<<', '>>'];

function tokenize(text: string): Tok[] {
  const root: Tok[] = [];
  const stack: Tok[][] = [root];
  const kinds: ('g' | 'case')[] = [];
  const push = (tok: Tok): void => void (stack[stack.length - 1] as Tok[]).push(tok);
  const open = (kind: 'g' | 'case'): void => {
    const group: Group = { t: kind, items: [] };
    push(group);
    stack.push(group.items);
    kinds.push(kind);
  };
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i] as string;
    const next = text[i + 1];
    if (/\s/.test(c)) {
      i++;
    } else if (c === '/' && next === '*') {
      // `/*! … */` and `/*M! … */` are executed by the server: not comments at all.
      if (text[i + 2] === '!' || (text[i + 2] === 'M' && text[i + 3] === '!')) throw new Unreadable('executable comment');
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
    } else if ((c === '-' && next === '-' && /\s/.test(text[i + 2] ?? ' ')) || c === '#') {
      const end = text.indexOf('\n', i);
      i = end === -1 ? n : end;
    } else if (c === "'" || c === '"') {
      // A string: skip to its closing quote (a doubled quote or a backslash escapes one).
      i++;
      while (i < n) {
        if (text[i] === '\\') i += 2;
        else if (text[i] === c && text[i + 1] === c) i += 2;
        else if (text[i] === c) break;
        else i++;
      }
      if (i >= n) throw new Unreadable('unterminated string');
      i++;
      push({ t: 'str' });
    } else if (c === '`') {
      let name = '';
      i++;
      while (i < n) {
        if (text[i] === '`' && text[i + 1] === '`') {
          name += '`';
          i += 2;
        } else if (text[i] === '`') break;
        else name += text[i++];
      }
      if (i >= n) throw new Unreadable('unterminated identifier');
      i++;
      push({ t: 'w', v: name.toLowerCase(), q: true });
    } else if (c === '?') {
      push({ t: 'param' });
      i++;
    } else if (c === '@') {
      const system = next === '@';
      i += system ? 2 : 1;
      while (i < n && (WORD_PART.test(text[i] as string) || text[i] === '.')) i++;
      push({ t: system ? 'sys' : 'var' });
    } else if (/[0-9]/.test(c)) {
      while (i < n && /[0-9A-Za-z_.]/.test(text[i] as string)) i++;
      push({ t: 'num' });
    } else if (WORD_START.test(c)) {
      let j = i + 1;
      while (j < n && WORD_PART.test(text[j] as string)) j++;
      const word = text.slice(i, j).toLowerCase();
      i = j;
      if (word === 'case') open('case');
      else if (word === 'end' && kinds[kinds.length - 1] === 'case') {
        stack.pop();
        kinds.pop();
      } else push({ t: 'w', v: word, q: false });
    } else if (c === '(') {
      open('g');
      i++;
    } else if (c === ')') {
      if (kinds.pop() !== 'g') throw new Unreadable('unbalanced parentheses');
      stack.pop();
      i++;
    } else {
      const op = OPERATORS.find((o) => text.startsWith(o, i));
      if (op === '||') push({ t: 'w', v: 'or', q: false });
      else if (op === '&&') push({ t: 'w', v: 'and', q: false });
      else if (op) push({ t: 'p', v: op });
      else if (c === '!') push({ t: 'w', v: 'not', q: false });
      else push({ t: 'p', v: c });
      i += op ? op.length : 1;
    }
  }
  if (stack.length !== 1) throw new Unreadable('unbalanced parentheses or CASE');
  return root;
}

/** An unquoted word, one of `words`. */
function isW(tok: Tok | undefined, ...words: string[]): tok is Word {
  return tok !== undefined && tok.t === 'w' && !tok.q && words.includes(tok.v);
}
const isP = (tok: Tok | undefined, v: string): boolean => tok !== undefined && tok.t === 'p' && tok.v === v;
const isGroup = (tok: Tok | undefined): tok is Group => tok !== undefined && tok.t === 'g';
const isName = (tok: Tok | undefined): tok is Word => tok !== undefined && tok.t === 'w';

/** `( select … )`, `( with … )`, or such a query in more parentheses. */
function startsQuery(items: Tok[]): boolean {
  const first = items[0];
  if (isW(first, 'select', 'with')) return true;
  return isGroup(first) && startsQuery(first.items);
}

/** Splits a token list at the top-level tokens `at` says are separators. */
function split(toks: Tok[], at: (tok: Tok, i: number) => boolean): Tok[][] {
  const parts: Tok[][] = [[]];
  toks.forEach((tok, i) => {
    if (at(tok, i)) parts.push([]);
    else (parts[parts.length - 1] as Tok[]).push(tok);
  });
  return parts;
}
const splitComma = (toks: Tok[]): Tok[][] => split(toks, (tok) => isP(tok, ','));

// ------------------------------------------------------------------------------------------------
// Reading SQL text: queries
// ------------------------------------------------------------------------------------------------

interface Source {
  /** The name the query uses for it. */
  alias: string;
  /** The tenant table (or `workspace`) behind it; null for anything else. */
  table: string | null;
  /**
   * A derived table or CTE: the output columns that carry the workspace of a filtered table of
   * its own query. Joining a tenant table to one of these is as good as a value.
   */
  anchors: ReadonlySet<string> | null;
}

interface Scope {
  parent: Scope | undefined;
  sources: Source[];
  /** CTE name -> its anchor columns. */
  ctes: Map<string, ReadonlySet<string>>;
}

/** What a condition guarantees about the sources of its query. */
interface Guarantee {
  /** Sources with `workspace = <value>`. */
  direct: Set<Source>;
  /** Pairs with `a.workspace = b.workspace`. */
  links: [Source, Source][];
}

/** The conditions of one query, with outer joins taken into account. */
interface Anchoring {
  direct: Set<Source>;
  /** `[a, b]`: if `a` is tied to a workspace value, so is `b`. */
  edges: [Source, Source][];
}

/**
 * What a reference to a workspace column stands for: a tenant table of this query ('local'), or
 * something already tied to a workspace ('anchor': a tenant table of an enclosing query, or a
 * derived table or CTE that passes a filtered workspace through; `here` says it is a source of
 * this very query).
 */
type Resolved = { kind: 'local'; source: Source } | { kind: 'anchor'; source: Source; here: boolean };
type JoinKind = 'inner' | 'left' | 'right' | 'none';

const NO_ANCHORS: ReadonlySet<string> = new Set();

const NOT_AN_ALIAS = new Set([
  'where', 'on', 'using', 'join', 'inner', 'left', 'right', 'cross', 'natural', 'straight_join', 'full', 'outer', 'order', 'group', 'having', 'limit', 'for', 'union',
  'except', 'intersect', 'force', 'use', 'ignore', 'partition', 'set', 'values', 'value', 'select', 'returning', 'lock', 'window', 'offset', 'into', 'procedure', 'fetch', 'as',
]);
const SELECT_MODIFIERS = new Set(['all', 'distinct', 'distinctrow', 'high_priority', 'straight_join', 'sql_small_result', 'sql_big_result', 'sql_buffer_result', 'sql_cache', 'sql_no_cache', 'sql_calc_found_rows']);

/** Statements that read or change no rows: session, transaction and catalogue commands. */
const HARMLESS = new Set(['show', 'begin', 'start', 'commit', 'rollback', 'savepoint', 'release', 'use', 'kill', 'unlock', 'flush', 'xa', 'help']);
/** Statements that run SQL from a string or outside the statement text. */
const DYNAMIC = new Set(['prepare', 'execute', 'deallocate', 'handler', 'call', 'load']);

type Found = Omit<WorkspaceFilterViolation, 'sql'>;

class Reader {
  readonly found: Found[] = [];

  constructor(private readonly database: string) {}

  // -- statements ---------------------------------------------------------------------------------

  statement(toks: Tok[]): void {
    const first = toks[0];
    if (isW(first, 'explain', 'describe', 'desc', 'analyze')) {
      // EXPLAIN / ANALYZE <statement>: ANALYZE runs it. `describe <table>` reads no rows.
      const at = toks.findIndex((tok, i) => i > 0 && (isW(tok, 'select', 'update', 'delete', 'insert', 'replace', 'with') || isGroup(tok)));
      if (at > 0) this.statement(toks.slice(at));
      // `describe <table> [column]` reads the catalogue only.
      else for (const tok of toks.slice(1)) if (isName(tok)) tok.used = true;
      return;
    }
    if (isW(first, 'select', 'with', 'values') || isGroup(first)) this.query(toks, undefined);
    else if (isW(first, 'update')) this.update(toks, undefined);
    else if (isW(first, 'delete')) this.delete(toks, undefined);
    else if (isW(first, 'insert', 'replace')) this.insert(toks, undefined);
    else {
      // SET, DO, CREATE … AS SELECT and the like: the queries inside them are queries all the same.
      const at = toks.findIndex((tok, i) => i > 0 && isW(tok, 'select', 'with'));
      if (at > 0) {
        this.subqueries(toks.slice(0, at), undefined);
        this.query(toks.slice(at), undefined);
      } else this.subqueries(toks, undefined);
    }
  }

  /** A query expression: `[WITH …] SELECT … [UNION …]`, or a DML statement after a WITH. */
  private query(toks: Tok[], parent: Scope | undefined): ReadonlySet<string> {
    if (!isW(toks[0], 'with')) return this.selects(toks, parent);
    // The CTEs live in a scope of their own, above the statement they belong to.
    const holder: Scope = { parent, sources: [], ctes: new Map() };
    let i = isW(toks[1], 'recursive') ? 2 : 1;
    for (;;) {
      const name = toks[i];
      if (!isName(name)) throw new Unreadable('WITH');
      name.used = true;
      i++;
      let columns: Tok[] | undefined;
      if (isGroup(toks[i]) && isW(toks[i + 1], 'as')) columns = (toks[i++] as Group).items;
      if (!isW(toks[i], 'as') || !isGroup(toks[i + 1])) throw new Unreadable('WITH');
      const body = (toks[i + 1] as Group).items;
      i += 2;
      // Known by name while its own body is read (a recursive CTE), without anchors yet.
      holder.ctes.set(name.v, NO_ANCHORS);
      const anchors = this.query(body, holder);
      // With a column list the names change: nothing is passed through under a known name.
      holder.ctes.set(name.v, columns ? NO_ANCHORS : anchors);
      if (isP(toks[i], ',')) i++;
      else break;
    }
    const rest = toks.slice(i);
    if (isW(rest[0], 'update')) this.update(rest, holder);
    else if (isW(rest[0], 'delete')) this.delete(rest, holder);
    else if (isW(rest[0], 'insert', 'replace')) this.insert(rest, holder);
    else return this.selects(rest, holder);
    return NO_ANCHORS;
  }

  /** SELECTs joined by UNION / EXCEPT / INTERSECT: each arm is a query of its own. */
  private selects(toks: Tok[], parent: Scope | undefined): ReadonlySet<string> {
    const arms = split(toks, (tok) => isW(tok, 'union', 'except', 'intersect'));
    if (arms.length === 1) return this.select(toks, parent);
    for (const arm of arms) this.select(isW(arm[0], 'all', 'distinct') ? arm.slice(1) : arm, parent);
    // Which column of a union carries a filtered workspace is not worked out: none does.
    return NO_ANCHORS;
  }

  private select(toks: Tok[], parent: Scope | undefined): ReadonlySet<string> {
    const first = toks[0];
    if (isGroup(first)) {
      // ( query ) [ORDER BY … LIMIT …]
      if (!startsQuery(first.items)) throw new Unreadable('parenthesised query');
      const anchors = this.query(first.items, parent);
      this.subqueries(toks.slice(1), parent);
      return anchors;
    }
    if (isW(first, 'values')) {
      this.subqueries(toks.slice(1), parent);
      return NO_ANCHORS;
    }
    if (isW(first, 'with')) return this.query(toks, parent);
    if (!isW(first, 'select')) throw new Unreadable('query');

    const clauses = this.clauses(toks.slice(1), ['from', 'where', 'group', 'having', 'window', 'order', 'limit', 'offset', 'for', 'lock', 'procedure', 'into', 'returning', 'fetch']);
    const scope: Scope = { parent, sources: [], ctes: new Map() };
    const anchoring: Anchoring = { direct: new Set(), edges: [] };
    for (const [name, part] of clauses) {
      if (name === 'from') this.tables(part, scope, anchoring);
    }
    for (const [name, part] of clauses) {
      if (name === 'from') continue;
      if (name === 'where') this.inner(anchoring, this.condition(part, scope));
      // `FOR UPDATE OF t`: the names after it are tables of this query.
      if (name === 'for') for (const tok of part) if (isName(tok)) tok.used = true;
      this.subqueries(part, scope);
    }
    const good = this.settle(scope, anchoring, 'select');
    return this.outputs(clauses.find(([name]) => name === '')?.[1] ?? [], scope, good);
  }

  private update(toks: Tok[], parent: Scope | undefined): void {
    let i = 1;
    while (isW(toks[i], 'low_priority', 'ignore')) i++;
    const set = toks.findIndex((tok, at) => at >= i && isW(tok, 'set'));
    if (set === -1) throw new Unreadable('UPDATE without SET');
    const scope: Scope = { parent, sources: [], ctes: new Map() };
    const anchoring: Anchoring = { direct: new Set(), edges: [] };
    this.tables(toks.slice(i, set), scope, anchoring);
    const clauses = this.clauses(toks.slice(set + 1), ['where', 'order', 'limit', 'returning', 'from']);
    for (const [name, part] of clauses) {
      // UPDATE … FROM is Postgres; MariaDB refuses it, and so does this reader.
      if (name === 'from') throw new Unreadable('UPDATE … FROM');
      // The SET list is not a condition: `set workspace_id = ?` filters nothing.
      if (name === 'where') this.inner(anchoring, this.condition(part, scope));
      this.subqueries(part, scope);
    }
    this.settle(scope, anchoring, 'update');
  }

  private delete(toks: Tok[], parent: Scope | undefined): void {
    let i = 1;
    while (isW(toks[i], 'low_priority', 'quick', 'ignore')) i++;
    const body = toks.slice(i);
    const from = body.findIndex((tok) => isW(tok, 'from'));
    if (from === -1) throw new Unreadable('DELETE without FROM');
    const clauses = this.clauses(body.slice(from + 1), ['using', 'where', 'order', 'limit', 'returning']);
    const afterFrom = clauses.find(([name]) => name === '')?.[1] ?? [];
    const using = clauses.find(([name]) => name === 'using')?.[1];
    // `DELETE t1, t2 FROM <tables>` and `DELETE FROM t1, t2 USING <tables>` name targets apart from the tables.
    const targets = from > 0 ? body.slice(0, from) : using ? afterFrom : [];
    for (const tok of targets) if (isName(tok)) tok.used = true;
    const scope: Scope = { parent, sources: [], ctes: new Map() };
    const anchoring: Anchoring = { direct: new Set(), edges: [] };
    this.tables(using ?? afterFrom, scope, anchoring);
    for (const [name, part] of clauses) {
      if (name === '' || name === 'using') continue;
      if (name === 'where') this.inner(anchoring, this.condition(part, scope));
      this.subqueries(part, scope);
    }
    this.settle(scope, anchoring, 'delete');
  }

  private insert(toks: Tok[], parent: Scope | undefined): void {
    const replace = isW(toks[0], 'replace');
    let i = 1;
    while (isW(toks[i], 'low_priority', 'delayed', 'high_priority', 'ignore')) i++;
    if (isW(toks[i], 'into')) i++;
    const [schema, name, after] = this.tableName(toks, i);
    i = after;
    const table = schema === undefined || schema === this.database.toLowerCase() ? name : null;
    if (isW(toks[i], 'partition') && isGroup(toks[i + 1])) i += 2;
    // The column list, unless the parentheses hold the SELECT.
    if (isGroup(toks[i]) && !startsQuery((toks[i] as Group).items)) i++;
    const rest = toks.slice(i);
    const upsert = rest.findIndex((tok, at) => isW(tok, 'on') && isW(rest[at + 1], 'duplicate') && isW(rest[at + 2], 'key') && isW(rest[at + 3], 'update'));
    const returning = rest.findIndex((tok) => isW(tok, 'returning'));
    const end = Math.min(upsert === -1 ? rest.length : upsert, returning === -1 ? rest.length : returning);
    const source = rest.slice(0, end);
    if (isW(source[0], 'select', 'with') || (isGroup(source[0]) && startsQuery(source[0].items))) this.query(source, parent);
    else this.subqueries(source, parent);
    this.subqueries(rest.slice(end), parent);
    if (table !== null && KEY_COLUMN.has(table) && (replace || upsert !== -1)) {
      this.found.push({ statement: replace ? 'replace' : 'insert', table, alias: table, problem: 'upsert' });
    }
  }

  // -- clauses ------------------------------------------------------------------------------------

  /**
   * Cuts a token list into its clauses at the top-level keywords in `names`. The part before
   * the first keyword has the name ''.
   */
  private clauses(toks: Tok[], names: string[]): [string, Tok[]][] {
    const out: [string, Tok[]][] = [['', []]];
    toks.forEach((tok, i) => {
      const next = toks[i + 1];
      const starts =
        isW(tok, ...names) &&
        (tok.v === 'group' || tok.v === 'order' ? isW(next, 'by') : tok.v === 'for' ? isW(next, 'update', 'share') : tok.v === 'lock' ? isW(next, 'in') : true);
      if (starts) out.push([(tok as Word).v, []]);
      else (out[out.length - 1] as [string, Tok[]])[1].push(tok);
    });
    return out;
  }

  /** `[schema .] name` at `i`: the names (lower case) and the index after them. */
  private tableName(toks: Tok[], i: number): [schema: string | undefined, name: string, after: number] {
    const first = toks[i];
    if (!isName(first) || (!first.q && NOT_AN_ALIAS.has(first.v))) throw new Unreadable('table name');
    first.used = true;
    if (isP(toks[i + 1], '.') && isName(toks[i + 2])) {
      const second = toks[i + 2] as Word;
      second.used = true;
      return [first.v, second.v, i + 3];
    }
    return [undefined, first.v, i + 1];
  }

  /** An optional `[AS] alias` at `i`. */
  private alias(toks: Tok[], i: number): [alias: string | undefined, after: number] {
    let at = i;
    const explicit = isW(toks[at], 'as');
    if (explicit) at++;
    const tok = toks[at];
    if (isName(tok) && (explicit || tok.q || !NOT_AN_ALIAS.has(tok.v))) {
      tok.used = true;
      return [tok.v, at + 1];
    }
    if (explicit) throw new Unreadable('alias');
    return [undefined, i];
  }

  /** True when a join keyword starts at `i` (`left(…)` and `right(…)` are functions). */
  private joinAt(toks: Tok[], i: number): boolean {
    const tok = toks[i];
    if (isW(tok, 'join', 'inner', 'cross', 'straight_join', 'natural')) return true;
    return isW(tok, 'left', 'right', 'full') && isW(toks[i + 1], 'join', 'outer');
  }

  /** A FROM list: tables, derived tables and joins. Adds its sources to `scope`. */
  private tables(toks: Tok[], scope: Scope, anchoring: Anchoring): Source[] {
    const all: Source[] = [];
    // Sources tied together so far by USING (workspace_id): their workspace_id is one column.
    let chained: Source[] = [];
    let i = 0;
    let kind: JoinKind = 'inner';
    while (i < toks.length) {
      if (all.length > 0) {
        if (isP(toks[i], ',')) {
          kind = 'inner';
          i++;
        } else {
          if (!this.joinAt(toks, i)) throw new Unreadable('FROM list');
          kind = 'inner';
          let promised = true;
          for (; ; i++) {
            const tok = toks[i];
            if (isW(tok, 'left')) kind = 'left';
            else if (isW(tok, 'right')) kind = 'right';
            // NATURAL joins on every column the two share; FULL keeps both sides: nothing is promised.
            else if (isW(tok, 'natural', 'full')) promised = false;
            else if (isW(tok, 'straight_join', 'join')) {
              i++;
              break;
            } else if (!isW(tok, 'inner', 'cross', 'outer')) throw new Unreadable('join');
          }
          if (!promised) kind = 'none';
        }
      }
      const [joined, after] = this.factor(toks, i, scope, anchoring);
      i = after;
      if (isW(toks[i], 'on')) {
        let end = i + 1;
        while (end < toks.length && !isP(toks[end], ',') && !this.joinAt(toks, end)) end++;
        const on = toks.slice(i + 1, end);
        i = end;
        this.join(anchoring, this.condition(on, scope), kind, all, joined);
        this.subqueries(on, scope);
      } else if (isW(toks[i], 'using') && isGroup(toks[i + 1])) {
        const columns = (toks[i + 1] as Group).items.filter(isName).map((tok) => tok.v);
        i += 2;
        const right = joined.length === 1 ? joined[0] : undefined;
        if (columns.includes('workspace_id') && right && this.hasWorkspaceColumn(right)) {
          // USING equates the joined table's workspace_id with the one column of that name on the
          // left: a single table, or tables already tied together by USING (workspace_id).
          const left = all.filter((s) => this.hasWorkspaceColumn(s));
          const one = left[0];
          if (one && (left.length === 1 || left.every((s) => chained.includes(s)))) {
            const tie: Guarantee = { direct: new Set(), links: [] };
            // A derived table that passes a filtered workspace through is as good as a value.
            if (one.table !== null && right.table !== null) tie.links.push([one, right]);
            else if (one.table !== null) tie.direct.add(one);
            else if (right.table !== null) tie.direct.add(right);
            this.join(anchoring, tie, kind, all, joined);
            chained = chained.includes(one) ? [...chained, right] : [one, right];
          }
        }
      }
      all.push(...joined);
    }
    return all;
  }

  private hasWorkspaceColumn(source: Source): boolean {
    return source.table !== null ? KEY_COLUMN.get(source.table) === 'workspace_id' : (source.anchors?.has('workspace_id') ?? false);
  }

  /** One entry of a FROM list at `i`: the sources it introduces, and the index after it. */
  private factor(toks: Tok[], i: number, scope: Scope, anchoring: Anchoring): [Source[], number] {
    let at = i;
    const lateral = isW(toks[at], 'lateral');
    if (lateral) at++;
    const tok = toks[at];
    if (isGroup(tok)) {
      if (startsQuery(tok.items) || isW(tok.items[0], 'values')) {
        // A derived table sees the tables before it only when it is LATERAL.
        const anchors = isW(tok.items[0], 'values') ? NO_ANCHORS : this.query(tok.items, lateral ? scope : scope.parent);
        const [alias, afterAlias] = this.alias(toks, at + 1);
        let end = afterAlias;
        // `( … ) AS t (a, b)` renames the columns: nothing is passed through under a known name.
        const renamed = alias !== undefined && isGroup(toks[end]);
        if (renamed) end++;
        const source: Source = { alias: alias ?? '', table: null, anchors: renamed ? NO_ANCHORS : anchors };
        scope.sources.push(source);
        return [[source], end];
      }
      // ( table [JOIN …] ): tables like any others.
      return [this.tables(tok.items, scope, anchoring), at + 1];
    }
    if (lateral) throw new Unreadable('LATERAL');
    const [schema, name, afterName] = this.tableName(toks, at);
    at = afterName;
    if (isGroup(toks[at])) {
      // A table function: json_table( … ) AS t.
      this.subqueries((toks[at] as Group).items, scope);
      const [alias, end] = this.alias(toks, at + 1);
      const source: Source = { alias: alias ?? name, table: null, anchors: NO_ANCHORS };
      scope.sources.push(source);
      return [[source], end];
    }
    if (isW(toks[at], 'partition') && isGroup(toks[at + 1])) at += 2;
    const [alias, afterAlias] = this.alias(toks, at);
    at = afterAlias;
    // Index hints: USE | FORCE | IGNORE INDEX | KEY [FOR …] ( … ).
    while (isW(toks[at], 'use', 'force', 'ignore') && isW(toks[at + 1], 'index', 'key')) {
      at += 2;
      while (at < toks.length && !isGroup(toks[at])) at++;
      at++;
    }
    let source: Source;
    const cte = schema === undefined ? this.cte(scope, name) : undefined;
    if (cte) source = { alias: alias ?? name, table: null, anchors: cte };
    else if (schema !== undefined && schema !== this.database.toLowerCase()) source = { alias: alias ?? name, table: null, anchors: null };
    else source = { alias: alias ?? name, table: KEY_COLUMN.has(name) ? name : null, anchors: null };
    scope.sources.push(source);
    return [[source], at];
  }

  private cte(scope: Scope, name: string): ReadonlySet<string> | undefined {
    for (let s: Scope | undefined = scope; s; s = s.parent) {
      const found = s.ctes.get(name);
      if (found) return found;
    }
    return undefined;
  }

  // -- conditions ---------------------------------------------------------------------------------

  /** What a WHERE or ON expression guarantees, whatever its other parts say. */
  private condition(toks: Tok[], scope: Scope): Guarantee {
    let expr = toks;
    while (expr.length === 1 && isGroup(expr[0]) && !startsQuery(expr[0].items)) expr = expr[0].items;
    const none: Guarantee = { direct: new Set(), links: [] };
    const ors = split(expr, (tok) => isW(tok, 'or'));
    if (ors.length > 1) {
      // Only what every branch guarantees.
      const branches = ors.map((part) => this.condition(part, scope));
      const first = branches[0] as Guarantee;
      return { direct: new Set([...first.direct].filter((s) => branches.every((b) => b.direct.has(s)))), links: [] };
    }
    if (expr.some((tok) => isW(tok, 'xor'))) return none;
    const ands = split(expr, (tok) => isW(tok, 'and'));
    if (ands.length > 1) {
      // (BETWEEN x AND y is cut in two here; neither half is a workspace condition.)
      const out: Guarantee = { direct: new Set(), links: [] };
      for (const part of ands) {
        const g = this.condition(part, scope);
        for (const s of g.direct) out.direct.add(s);
        out.links.push(...g.links);
      }
      return out;
    }
    return this.predicate(expr, scope);
  }

  /** One comparison. Only these exact shapes say anything about a workspace. */
  private predicate(toks: Tok[], scope: Scope): Guarantee {
    const out: Guarantee = { direct: new Set(), links: [] };
    const pair = (left: Tok[], right: Tok[]): void => {
      const l = this.reference(left, scope);
      const r = this.reference(right, scope);
      if (l && r) {
        if (l.kind === 'local' && r.kind === 'local') {
          if (l.source !== r.source) out.links.push([l.source, r.source]);
        } else if (l.kind === 'local') out.direct.add(l.source);
        else if (r.kind === 'local') out.direct.add(r.source);
      } else if (l?.kind === 'local' && isValue(right)) out.direct.add(l.source);
      else if (r?.kind === 'local' && isValue(left)) out.direct.add(r.source);
    };

    const equals = toks.findIndex((tok) => isP(tok, '='));
    if (equals > 0 && toks.filter((tok) => isP(tok, '=')).length === 1) {
      const left = toks.slice(0, equals);
      const right = toks.slice(equals + 1);
      const [lg, rg] = [left[0], right[0]];
      if (left.length === 1 && right.length === 1 && isGroup(lg) && isGroup(rg) && !startsQuery(lg.items) && !startsQuery(rg.items)) {
        // (workspace_id, id) = (?, ?)
        const ls = splitComma(lg.items);
        const rs = splitComma(rg.items);
        if (ls.length === rs.length && ls.length > 1) ls.forEach((item, k) => pair(item, rs[k] as Tok[]));
      } else pair(left, right);
      return out;
    }
    const inAt = toks.findIndex((tok) => isW(tok, 'in'));
    const list = toks[inAt + 1];
    if (inAt > 0 && inAt === toks.length - 2 && isGroup(list) && !startsQuery(list.items) && !isW(toks[inAt - 1], 'not')) {
      const left = toks.slice(0, inAt);
      const rows = splitComma(list.items);
      const lg = left[0];
      if (left.length === 1 && isGroup(lg) && !startsQuery(lg.items)) {
        // (workspace_id, id) in ((?, ?), (?, ?))
        const columns = splitComma(lg.items);
        const tuples = rows.map((row) => (row.length === 1 && isGroup(row[0]) && !startsQuery(row[0].items) ? splitComma(row[0].items) : null));
        if (columns.length > 1 && tuples.length > 0 && tuples.every((t) => t !== null && t.length === columns.length)) {
          columns.forEach((column, k) => {
            const ref = this.reference(column, scope);
            if (ref?.kind === 'local' && tuples.every((t) => isValue((t as Tok[][])[k] as Tok[]))) out.direct.add(ref.source);
          });
        }
      } else {
        const ref = this.reference(left, scope);
        if (ref?.kind === 'local' && rows.length > 0 && rows.every(isValue)) out.direct.add(ref.source);
      }
    }
    return out;
  }

  /**
   * If `toks` is nothing but a reference to a workspace column (`workspace_id`, `p.workspace_id`,
   * `db.part.workspace_id`; `id` for the workspace table): a source of this query, or something
   * outside it that is tied to a workspace (a tenant table of an enclosing query, a derived table
   * or CTE that passes one through).
   */
  private reference(toks: Tok[], scope: Scope): Resolved | null {
    if (!(toks.length === 1 || toks.length === 3 || toks.length === 5)) return null;
    for (let k = 0; k < toks.length; k++) if (k % 2 === 0 ? !isName(toks[k]) : !isP(toks[k], '.')) return null;
    const column = (toks[toks.length - 1] as Word).v;
    // (A derived table may hand the workspace out under another name: `d.w`. Only with its qualifier.)
    if (toks.length === 1 && column !== 'workspace_id' && column !== 'id') return null;
    const carries = (source: Source): boolean => (source.table !== null ? KEY_COLUMN.get(source.table) === column : (source.anchors?.has(column) ?? false));
    if (toks.length > 1) {
      const qualifier = (toks[toks.length - 3] as Word).v;
      for (let s: Scope | undefined = scope; s; s = s.parent) {
        const source = s.sources.find((x) => x.alias === qualifier);
        if (!source) continue;
        if (!carries(source)) return null;
        return s === scope && source.table !== null ? { kind: 'local', source } : { kind: 'anchor', source, here: s === scope };
      }
      // A name this statement does not define: the server will refuse it; it proves nothing.
      return null;
    }
    // Unqualified: the one source of this query that has such a column.
    if (column === 'id') {
      const only = scope.sources.length === 1 ? scope.sources[0] : undefined;
      return only && only.table === 'workspace' ? { kind: 'local', source: only } : null;
    }
    const candidates = scope.sources.filter((s) => this.hasWorkspaceColumn(s));
    const only = candidates.length === 1 ? candidates[0] : undefined;
    if (!only) return null;
    return only.table !== null ? { kind: 'local', source: only } : { kind: 'anchor', source: only, here: true };
  }

  /** Conditions that apply to every row of the query: WHERE, and the ON of an inner join. */
  private inner(anchoring: Anchoring, g: Guarantee): void {
    for (const s of g.direct) anchoring.direct.add(s);
    for (const [a, b] of g.links) anchoring.edges.push([a, b], [b, a]);
  }

  /** The ON (or USING) of a join between the tables `left` and the joined ones `right`. */
  private join(anchoring: Anchoring, g: Guarantee, kind: JoinKind, left: Source[], right: Source[]): void {
    if (kind === 'inner') return this.inner(anchoring, g);
    if (kind === 'none') return;
    // An outer join keeps every row of one side: its ON filters only the other side.
    const [kept, filtered] = kind === 'left' ? [left, right] : [right, left];
    for (const s of g.direct) if (filtered.includes(s)) anchoring.direct.add(s);
    for (const [a, b] of g.links) {
      if (filtered.includes(a) && filtered.includes(b)) anchoring.edges.push([a, b], [b, a]);
      else if (kept.includes(a) && filtered.includes(b)) anchoring.edges.push([a, b]);
      else if (kept.includes(b) && filtered.includes(a)) anchoring.edges.push([b, a]);
    }
  }

  /** Records every tenant table of the query that is not tied to a workspace value. Returns the ones that are. */
  private settle(scope: Scope, anchoring: Anchoring, statement: FilteredStatement): Set<Source> {
    const good = new Set(anchoring.direct);
    for (let grew = true; grew; ) {
      grew = false;
      for (const [from, to] of anchoring.edges) {
        if (good.has(from) && !good.has(to)) {
          good.add(to);
          grew = true;
        }
      }
    }
    for (const source of scope.sources) {
      if (source.table !== null && !good.has(source)) this.found.push({ statement, table: source.table, alias: source.alias || source.table, problem: 'no-filter' });
    }
    return good;
  }

  /**
   * The columns of a select list that carry the workspace of a filtered table: what a query
   * around this one may join on when this one is its derived table or CTE.
   */
  private outputs(list: Tok[], scope: Scope, good: Set<Source>): ReadonlySet<string> {
    const out = new Set<string>();
    let items = list;
    while (isW(items[0], ...SELECT_MODIFIERS)) items = items.slice(1);
    const all = (source: Source): void => {
      if (source.table !== null) {
        if (good.has(source)) out.add(KEY_COLUMN.get(source.table) as string);
      } else for (const column of source.anchors ?? []) out.add(column);
    };
    for (const item of splitComma(items)) {
      if (item.length === 1 && isP(item[0], '*')) {
        scope.sources.forEach(all);
        continue;
      }
      if (item.length === 3 && isName(item[0]) && isP(item[1], '.') && isP(item[2], '*')) {
        const source = scope.sources.find((s) => s.alias === (item[0] as Word).v);
        if (source) all(source);
        continue;
      }
      // <reference> [[AS] name]
      let expr = item;
      let name: string | undefined;
      const last = item[item.length - 1];
      if (item.length >= 3 && isW(item[item.length - 2], 'as') && isName(last)) {
        name = last.v;
        expr = item.slice(0, -2);
      } else if ((item.length === 2 || item.length === 4) && isName(last) && !isP(item[item.length - 2], '.')) {
        name = last.v;
        expr = item.slice(0, -1);
      }
      const ref = this.reference(expr, scope);
      if (!ref) continue;
      // A filtered table of this query, or a derived table of this query that passes one through.
      if (ref.kind === 'local' ? good.has(ref.source) : ref.here) out.add(name ?? (expr[expr.length - 1] as Word).v);
    }
    return out;
  }

  /** Every subquery inside an expression is a query of its own (it may refer to `scope`). */
  private subqueries(toks: Tok[], scope: Scope | undefined): void {
    for (const tok of toks) {
      if (tok.t === 'g' && startsQuery(tok.items)) this.query(tok.items, scope);
      else if (tok.t === 'g' || tok.t === 'case') this.subqueries(tok.items, scope);
    }
  }
}

/** A bound parameter, a literal or a user variable: nothing that depends on a row. */
function isValue(toks: Tok[]): boolean {
  const first = toks[0];
  if (toks.length === 1) return first !== undefined && (first.t === 'param' || first.t === 'str' || first.t === 'num' || first.t === 'var');
  return toks.length === 2 && isP(first, '-') && toks[1]?.t === 'num';
}

function everyToken(toks: Tok[], visit: (tok: Tok, i: number, siblings: Tok[]) => void): void {
  toks.forEach((tok, i) => {
    visit(tok, i, toks);
    if (tok.t === 'g' || tok.t === 'case') everyToken(tok.items, visit);
  });
}

/**
 * Checks the text of one statement. Returns what is wrong with it, per tenant table; an empty
 * list when it is fine (or touches no tenant table at all).
 */
export function checkSqlText(text: string, database: string): Found[] {
  let toks: Tok[];
  try {
    toks = tokenize(text);
  } catch {
    // Not even its words can be told apart: refuse it if a tenant table's name is in it at all.
    const lower = text.toLowerCase();
    return [...KEY_COLUMN.keys()].filter((t) => new RegExp(`(^|[^a-z0-9_$])${t}([^a-z0-9_$]|$)`).test(lower)).map((t) => ({ statement: 'other', table: t, alias: t, problem: 'unreadable' }));
  }
  while (isP(toks[toks.length - 1], ';')) toks = toks.slice(0, -1);
  const first = toks[0];
  if (first === undefined) return [];
  const statement: FilteredStatement = isW(first, 'update', 'delete', 'insert', 'replace') ? (first.v as FilteredStatement) : isW(first, 'select', 'with') || isGroup(first) ? 'select' : 'other';

  // Names of tenant tables anywhere in the statement (strings and comments are gone already).
  const named: { tok: Word; before: Tok | undefined; before2: Tok | undefined; after: Tok | undefined }[] = [];
  let dynamic = isW(first, ...DYNAMIC);
  everyToken(toks, (tok, i, siblings) => {
    if (tok.t === 'w' && KEY_COLUMN.has(tok.v)) named.push({ tok, before: siblings[i - 1], before2: siblings[i - 2], after: siblings[i + 1] });
    if (isW(tok, 'execute') && isW(siblings[i + 1], 'immediate')) dynamic = true;
    // `??` is the driver's placeholder for an identifier: the table would be named by a bound
    // value, where this check cannot see it. (Kysely never writes one; two interpolations back
    // to back in a raw template do.)
    if (tok.t === 'param' && siblings[i + 1]?.t === 'param') dynamic = true;
  });
  if (dynamic) return [{ statement: 'other', table: '(unknown)', alias: '(unknown)', problem: 'dynamic' }];
  if (named.length === 0) return [];
  // Session and catalogue commands read no rows, unless a query hides inside (BEGIN NOT ATOMIC … END, SHOW … WHERE (SELECT …)).
  let hidesQuery = isW(first, 'begin') && toks.length > 2;
  everyToken(toks, (tok) => {
    if (isW(tok, 'select', 'update', 'delete', 'insert', 'replace')) hidesQuery = true;
  });
  if (isW(first, ...HARMLESS) && !hidesQuery) return [];

  const reader = new Reader(database);
  let understood = true;
  try {
    if (toks.some((tok) => isP(tok, ';'))) throw new Unreadable('more than one statement');
    reader.statement(toks);
  } catch (err) {
    if (!(err instanceof Unreadable)) throw err;
    understood = false;
  }
  const found = [...reader.found];
  // Whatever names a tenant table without the reader having placed it.
  const db = database.toLowerCase();
  const unplaced = new Set<string>();
  for (const { tok, before, before2, after } of named) {
    if (understood) {
      if (tok.used) continue;
      // `x.part` is a column of x (but `<this database>.part` is the table); `part.x` and `AS part` use a name defined elsewhere.
      if (isP(before, '.') && !(isName(before2) && before2.v === db)) continue;
      if (isP(after, '.') || isW(before, 'as')) continue;
    }
    unplaced.add(tok.v);
  }
  for (const table of unplaced) {
    if (!found.some((f) => f.table === table)) found.push({ statement, table, alias: table, problem: 'unreadable' });
  }
  return found;
}

// ------------------------------------------------------------------------------------------------
// The check on a pool
// ------------------------------------------------------------------------------------------------

const sameTables = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && [...a].sort().join() === [...b].sort().join();

export function createWorkspaceFilter(opts: { database: string; enabled?: boolean }): WorkspaceFilter {
  const violations: WorkspaceFilterViolation[] = [];
  const allowed: AllowedCrossWorkspaceQuery[] = [];

  const filter: WorkspaceFilter = {
    enabled: opts.enabled ?? true,
    violations,
    allowed,
    beforeQuery(sql: string): void {
      if (!filter.enabled) return;
      const found: WorkspaceFilterViolation[] = checkSqlText(sql, opts.database).map((v) => ({ ...v, sql }));
      if (found.length === 0) return;
      let note = '';
      const scan = crossWorkspaceScan();
      if (scan) {
        const tables: readonly string[] = scan.tables;
        const outside = found.filter((v) => (v.problem !== 'no-filter' && v.problem !== 'unreadable') || !tables.includes(v.table));
        const listed = scan.reason.startsWith('test:') || CROSS_WORKSPACE_ALLOWED.some((e) => e.reason === scan.reason && sameTables(e.tables, tables));
        if (outside.length > 0) {
          note = `This runs inside acrossWorkspaces("${scan.reason}"), which covers only ${tables.join(', ')}: not ${[...new Set(outside.map((v) => (v.problem === 'upsert' ? `an upsert on ${v.table}` : v.table)))].join(', ')}.`;
        } else if (!listed) {
          note = `This runs inside acrossWorkspaces("${scan.reason}"), which is not listed with these tables in test/helpers/cross-workspace-allowed.ts (a test’s own reason starts with "test:").`;
        } else if (scan.used >= scan.statements) {
          note = `This runs inside acrossWorkspaces("${scan.reason}"), which covers ${scan.statements} statement(s) and has let ${scan.used} through already: wrap each statement on its own.`;
        } else {
          scan.used++;
          for (const v of found) allowed.push({ ...v, reason: scan.reason });
          return;
        }
      }
      violations.push(...found);
      throw new WorkspaceFilterError(found, note);
    },
    assertClean(): void {
      if (violations.length === 0) return;
      const seen = violations.splice(0);
      throw new WorkspaceFilterError(seen);
    },
    reset(): void {
      violations.length = 0;
      allowed.length = 0;
    },
  };
  return filter;
}
