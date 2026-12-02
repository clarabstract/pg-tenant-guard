import type { Sql, TransactionSql } from 'postgres';

/** The transaction-local settings every tenant transaction sets. Policies read them with `current_setting`. */
export const SETTINGS = {
  tenantId: 'app.tenant_id',
  userId: 'app.user_id',
  roles: 'app.roles',
} as const;

/** Who a transaction runs for. All three are set on every transaction, never only some. */
export interface TenantScope {
  /** The tenant's UUID, in the standard 36-character text form. */
  tenantId: string;
  /** The user's UUID, in the standard 36-character text form. */
  userId: string;
  /** The user's roles in that tenant. Stored comma-separated, so a role can't contain a comma. */
  roles: readonly string[];
  /** Run where no write can succeed: `BEGIN READ ONLY`. */
  readOnly?: boolean;
}

/** How every tenant transaction on a pool is opened, as opposed to who it is for. */
export interface TenantTransactionOptions {
  /**
   * The schemas the work's unqualified names are looked up in, in order.
   * Each transaction pins `search_path` to `pg_catalog`, then these, then
   * `pg_temp`, whatever the connection's own `search_path` is. Defaults to
   * `['public']`.
   */
  searchPath?: readonly string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Thrown before any SQL is sent when a scope can't be set safely. */
export class InvalidTenantScopeError extends Error {
  override name = 'InvalidTenantScopeError';
}

/**
 * Thrown when a transaction is not, or is no longer, confined to its scope:
 * the connection came to it carrying state another transaction could have
 * left (a session-level `app.*` setting, another database role, temporary
 * objects or WITH HOLD cursors), or the work changed a setting, the database
 * role or the `search_path`, ended the transaction, or left such state
 * behind. The transaction is rolled back where it is still open, and the
 * connection is closed rather than returned to the pool.
 */
export class TenantTransactionError extends Error {
  override name = 'TenantTransactionError';
}

interface ScopeState {
  tenant_id: string | null;
  user_id: string | null;
  roles: string | null;
  search_path: string | null;
  db_role: string;
  login: string;
  read_only: string;
  /** When the current transaction started, in seconds since the epoch to the microsecond: only a new transaction changes it. */
  xact_start: string | null;
  /** Whether the session has a temporary schema; only then can it hold temporary objects. */
  temp_schema: boolean;
  /** Filled in by the guard: counted only when there is a temporary schema, 0 otherwise. */
  temp_objects?: number;
  held_cursors: number;
}

interface OpeningState extends ScopeState {
  session_tenant_id: string | null;
  session_user_id: string | null;
  session_roles: string | null;
}

// Every catalog with a namespace column. Anything in the session's temporary
// schema outlives the transaction: a temporary table or sequence keeps rows,
// and a temporary type (a domain named `text`, say) is found before
// pg_catalog's by any query that doesn't put pg_temp last, so it can run its
// own checks on the next tenant's values. Counted only when the session has
// a temporary schema: a session without one holds no temporary objects, and
// pg_my_temp_schema() is then 0, which global rows such as those of an
// `ALTER DEFAULT PRIVILEGES` without `IN SCHEMA` carry too. Exported for the
// test that keeps this list complete.
export const TEMP_SCHEMA_CATALOGS = [
  ['pg_class', 'relnamespace'],
  ['pg_collation', 'collnamespace'],
  ['pg_constraint', 'connamespace'],
  ['pg_conversion', 'connamespace'],
  ['pg_default_acl', 'defaclnamespace'],
  ['pg_extension', 'extnamespace'],
  ['pg_opclass', 'opcnamespace'],
  ['pg_operator', 'oprnamespace'],
  ['pg_opfamily', 'opfnamespace'],
  ['pg_proc', 'pronamespace'],
  ['pg_publication_namespace', 'pnnspid'],
  ['pg_statistic_ext', 'stxnamespace'],
  ['pg_ts_config', 'cfgnamespace'],
  ['pg_ts_dict', 'dictnamespace'],
  ['pg_ts_parser', 'prsnamespace'],
  ['pg_ts_template', 'tmplnamespace'],
  ['pg_type', 'typnamespace'],
] as const;

// Everything is schema-qualified, and no type is named, so that nothing on
// the connection's search_path (a function, a temporary type) can answer
// instead: the opening query runs before the path is pinned, and the closing
// one after work that may have changed it.
// Sent only when the session has a temporary schema; no rows if it has none by then.
const TEMP_OBJECTS_SQL = `
  select (select pg_catalog.sum(n)::int from (${TEMP_SCHEMA_CATALOGS.map(
    ([catalog, column]) =>
      `select pg_catalog.count(*) n from pg_catalog.${catalog} where ${column} OPERATOR(pg_catalog.=) pg_catalog.pg_my_temp_schema()`,
  ).join(' union all ')}) temp_schema_objects) as temp_objects
  where pg_catalog.pg_my_temp_schema() OPERATOR(pg_catalog.<>) 0`;

// Session state only: nothing here reads a catalog table or the lock table,
// so the checks cost about what setting the scope does. The transaction's
// start time, to the microsecond (EXTRACT is grammar, so pg_catalog's), marks
// the same transaction: SQL can't set it, and a COMMIT or ROLLBACK in the
// work, followed by anything at all, gives a new one.
const COMMON_STATE = `
         current_user as db_role,
         session_user as login,
         pg_catalog.current_setting('transaction_read_only') as read_only,
         extract(epoch from pg_catalog.transaction_timestamp()) as xact_start,
         pg_catalog.pg_my_temp_schema() OPERATOR(pg_catalog.<>) 0 as temp_schema,
         (select pg_catalog.count(*) from pg_catalog.pg_cursors where is_holdable)::int as held_cursors`;

// Run as the last query inside the transaction; the work's changes roll back if it fails.
const STATE_SQL = `
  select pg_catalog.current_setting('app.tenant_id', true) as tenant_id,
         pg_catalog.current_setting('app.user_id', true) as user_id,
         pg_catalog.current_setting('app.roles', true) as roles,
         pg_catalog.current_setting('search_path') as search_path,${COMMON_STATE}`;

// Run after a rollback, outside any transaction: what the connection would carry into the next one.
const LEFTOVER_SQL = `
  select pg_catalog.current_setting('app.tenant_id', true) as session_tenant_id,
         pg_catalog.current_setting('app.user_id', true) as session_user_id,
         pg_catalog.current_setting('app.roles', true) as session_roles,${COMMON_STATE}`;

// Run first in the transaction, before the path is pinned. The session's own
// app.* values are read in the materialized CTE, before they're set, so a
// value left at session level is seen. $1-$6: name, value for the tenant,
// user and roles; $7: the search_path.
const OPENING_SQL = `
  with session_setting as materialized (
    select pg_catalog.current_setting('app.tenant_id', true) as tenant_id,
           pg_catalog.current_setting('app.user_id', true) as user_id,
           pg_catalog.current_setting('app.roles', true) as roles
  )
  select s.tenant_id as session_tenant_id, s.user_id as session_user_id, s.roles as session_roles,
         pg_catalog.set_config($1, $2, true) as tenant_id,
         pg_catalog.set_config($3, $4, true) as user_id,
         pg_catalog.set_config($5, $6, true) as roles,
         pg_catalog.set_config('search_path', $7, true) as search_path,${COMMON_STATE}
  from session_setting s`;

// The guard's fixed queries are prepared (where the pool allows it), so each
// is parsed and planned once per connection rather than once per transaction.
const PREPARED = { prepare: true, simple: false } as const;

// One simple-protocol message, so every statement reaches the same backend.
// RESET ALL: session settings left by work that ended its transaction (a
// statement_timeout, say) could stop the rest. RESET ROLE: a backend may only
// signal itself with the login's rights, so any SET ROLE goes first.
const DESTROY_SQL = 'rollback; reset all; reset role; select pg_catalog.pg_terminate_backend(pg_catalog.pg_backend_pid())';

interface Expected {
  tenantId: string;
  userId: string;
  roles: string;
  searchPath: string;
  readOnly: string;
}

const empty = (value: unknown) => value === null || value === '';

/** What the connection carries over from before: refused, since another tenant's transaction may have left it. */
function leftoverProblem(state: Partial<OpeningState>): string | undefined {
  if (!empty(state.session_tenant_id) || !empty(state.session_user_id) || !empty(state.session_roles)) {
    return 'carries a session-level app.* setting';
  }
  if (typeof state.login !== 'string' || state.db_role !== state.login) return 'runs as a role other than its login (SET ROLE)';
  if (state.temp_objects !== 0) return 'holds temporary objects';
  if (state.held_cursors !== 0) return 'holds WITH HOLD cursors';
  return undefined;
}

/** Whether the state shows a transaction other than the one that started at `xactStart`. */
function otherTransaction(state: Partial<ScopeState>, xactStart: string): boolean {
  return typeof state.xact_start !== 'string' || state.xact_start !== xactStart;
}

function scopeProblem(state: Partial<ScopeState>, expected: Expected, xactStart?: string): string | undefined {
  if (typeof state.xact_start !== 'string' || (xactStart !== undefined && otherTransaction(state, xactStart))) {
    return 'it is no longer the same transaction';
  }
  if (state.tenant_id !== expected.tenantId || state.user_id !== expected.userId || state.roles !== expected.roles) {
    return 'the tenant, user or roles are not the ones set';
  }
  if (typeof state.login !== 'string' || state.db_role !== state.login) return 'the database role is not the login (SET ROLE)';
  if (state.search_path !== expected.searchPath) return 'the search_path is not the one pinned';
  if (state.read_only !== expected.readOnly) return `transaction_read_only is ${state.read_only}, not ${expected.readOnly}`;
  if (state.temp_objects !== 0) return 'the connection holds temporary objects, which would outlive the transaction';
  if (state.held_cursors !== 0) return 'the connection holds WITH HOLD cursors, which would outlive the transaction';
  return undefined;
}

function checkScope(scope: TenantScope): void {
  if (scope === null || typeof scope !== 'object') throw new InvalidTenantScopeError('A tenant scope is required');
  if (typeof scope.tenantId !== 'string' || !UUID.test(scope.tenantId)) {
    throw new InvalidTenantScopeError('tenantId must be a UUID');
  }
  if (typeof scope.userId !== 'string' || !UUID.test(scope.userId)) {
    throw new InvalidTenantScopeError('userId must be a UUID');
  }
  if (!Array.isArray(scope.roles)) throw new InvalidTenantScopeError('roles must be an array');
  for (const role of scope.roles) {
    if (typeof role !== 'string' || role.length === 0 || role.includes(',')) {
      throw new InvalidTenantScopeError('each role must be a non-empty string without commas');
    }
  }
  if (scope.readOnly !== undefined && typeof scope.readOnly !== 'boolean') {
    throw new InvalidTenantScopeError('readOnly must be a boolean');
  }
}

/** The service's schemas, checked: `searchPath` as given, or `['public']`. Shared with the wall check. */
export function serviceSchemas(searchPath: readonly string[] | undefined): readonly string[] {
  const schemas = searchPath ?? ['public'];
  if (!Array.isArray(schemas)) throw new InvalidTenantScopeError('searchPath must be an array of schema names');
  for (const schema of schemas) {
    if (typeof schema !== 'string' || schema.length === 0 || schema.length > 63 || schema.includes('\0')) {
      throw new InvalidTenantScopeError('each searchPath entry must be a schema name');
    }
    if (/^pg_(catalog|temp)$/i.test(schema)) {
      throw new InvalidTenantScopeError('searchPath must not name pg_catalog or pg_temp; pg_catalog is always searched first and pg_temp last');
    }
  }
  return schemas;
}

/**
 * The search_path text: pg_catalog, then each schema quoted, then pg_temp.
 * pg_catalog first, where Postgres puts it when a path leaves it out, so a
 * function of the same name in the service's schemas (a `public.lower(text)`
 * left by a migration) can't stand in for a built-in; pg_temp named last,
 * since otherwise it is searched first.
 */
function searchPathFor(options: TenantTransactionOptions): string {
  return ['pg_catalog', ...serviceSchemas(options.searchPath).map((s) => `"${s.replaceAll('"', '""')}"`), 'pg_temp'].join(', ');
}

/** Rolls back, then closes the backend, so the pool can't hand this connection to anyone else. */
async function destroyConnection(tx: TransactionSql): Promise<void> {
  await tx.unsafe(DESTROY_SQL).catch(() => {});
}

/** Fills in `temp_objects`: the full catalog count, sent only when the session has a temporary schema. */
async function withTempObjects<S extends Partial<ScopeState>>(tx: TransactionSql, state: S): Promise<S> {
  if (state.temp_schema === false) return { ...state, temp_objects: 0 };
  const [row] = await tx.unsafe<{ temp_objects: number | null }[]>(TEMP_OBJECTS_SQL);
  return { ...state, temp_objects: row?.temp_objects ?? 0 };
}

/**
 * Runs `work` in one transaction confined to one tenant. The tenant, user and
 * roles are set with `set_config(..., true)`, so they last only until this
 * transaction ends and never carry over to the next one on the same
 * connection, and `search_path` is pinned the same way to `pg_catalog`,
 * then `options.searchPath`, then `pg_temp`. The transaction
 * commits when `work` resolves and rolls back when it throws.
 *
 * It refuses, with `TenantTransactionError`, a connection that comes to it
 * with a session-level `app.*` setting, a role other than its login, or
 * temporary objects or WITH HOLD cursors in it. Before it commits it checks
 * that the settings, the role, the `search_path` and the read-only mode are
 * still the ones it set, that it is still the same transaction, and that no
 * temporary object or WITH HOLD cursor exists. When the work throws it checks
 * the same where it still can. On any refusal the transaction is rolled back
 * and the connection is closed, never returned to the pool.
 */
export async function tenantTransaction<T>(
  sql: Sql,
  scope: TenantScope,
  work: (tx: TransactionSql) => Promise<T>,
  options: TenantTransactionOptions = {},
): Promise<T> {
  checkScope(scope);
  if (options === null || typeof options !== 'object') throw new InvalidTenantScopeError('options must be an object');
  const searchPath = searchPathFor(options);
  const tenantId = scope.tenantId.toLowerCase();
  const userId = scope.userId.toLowerCase();
  const roles = scope.roles.join(',');
  const mode = scope.readOnly ? 'read only' : 'read write';
  const expected: Expected = { tenantId, userId, roles, searchPath, readOnly: scope.readOnly ? 'on' : 'off' };
  let refusal: TenantTransactionError | undefined;

  async function refuse(tx: TransactionSql, message: string, cause?: unknown): Promise<never> {
    refusal = new TenantTransactionError(message, cause === undefined ? undefined : { cause });
    await destroyConnection(tx);
    throw refusal;
  }

  try {
    const result = await sql.begin(mode, async (tx) => {
      const started = await tx
        .unsafe<OpeningState[]>(OPENING_SQL, [SETTINGS.tenantId, tenantId, SETTINGS.userId, userId, SETTINGS.roles, roles, searchPath], PREPARED)
        .then(([row]) => (row ? withTempObjects(tx, row) : undefined))
        .catch(async (error: unknown) => {
          // A connection the guard can't even check is not given to anyone else either.
          await destroyConnection(tx);
          throw error;
        });
      if (!started) return refuse(tx, 'Could not read the connection state before the work ran');
      const leftover = leftoverProblem(started);
      if (leftover) return refuse(tx, `Refused a connection that ${leftover}; it was closed`);
      const opening = scopeProblem(started, expected);
      if (opening) return refuse(tx, `The transaction did not start in its scope: ${opening}`);
      const xactStart = started.xact_start!;

      let value: T;
      try {
        // postgres.js queries run only when awaited; an array of them is run as sql.begin would.
        const out: unknown = work(tx);
        value = (Array.isArray(out) ? await Promise.all(out) : await out) as T;
      } catch (error) {
        await checkAfterFailure(tx, xactStart, error);
        throw error;
      }
      let failure: unknown;
      const ended = await readState(tx).catch((error: unknown) => void (failure = error));
      if (!ended) {
        await checkLeftovers(tx, failure);
        throw failure ?? new TenantTransactionError('Could not read the transaction state after the work');
      }
      const closing = scopeProblem(ended, expected, xactStart);
      if (closing) {
        const outcome = otherTransaction(ended, xactStart)
          ? 'Anything it wrote after ending the transaction is not undone'
          : 'Everything it wrote was rolled back';
        return refuse(tx, `The work left its scope: ${closing}. ${outcome}`);
      }
      return value;
    });
    return result as T;
  } catch (error) {
    // The backend closing under postgres.js may surface as a connection error; the refusal is what happened.
    if (refusal) throw refusal;
    throw error;
  }

  /** The state at the end of the work, with temporary objects counted if there could be any. */
  async function readState(tx: TransactionSql): Promise<ScopeState | undefined> {
    const [row] = await tx.unsafe<ScopeState[]>(STATE_SQL, [], PREPARED);
    return row ? withTempObjects(tx, row) : undefined;
  }

  /**
   * When the work throws, the transaction may still be ours (then rolling it
   * back undoes everything) or the work may have ended it. If the state can
   * still be read in this transaction, it must be the same one; if not (it
   * failed), roll back and check what the connection would carry over.
   */
  async function checkAfterFailure(tx: TransactionSql, xactStart: string, error: unknown): Promise<void> {
    const state = await tx.unsafe<ScopeState[]>(STATE_SQL, [], PREPARED).then((rows) => rows[0], () => undefined);
    if (state) {
      if (otherTransaction(state, xactStart)) await refuse(tx, 'The work ended its own transaction, then failed. Anything it wrote after that is not undone', error);
      return;
    }
    await checkLeftovers(tx, error);
  }

  /** When the transaction can't be read (it failed), roll it back and check what the connection would carry over. */
  async function checkLeftovers(tx: TransactionSql, error: unknown): Promise<void> {
    await tx.unsafe('rollback').catch(() => {});
    const leftover = await tx
      .unsafe<OpeningState[]>(LEFTOVER_SQL, [], PREPARED)
      .then(([row]) => (row ? withTempObjects(tx, row) : undefined))
      .catch(() => undefined);
    if (!leftover) {
      // Can't tell what the connection carries (or it is already gone): close it, and report the work's own error.
      await destroyConnection(tx);
      return;
    }
    const problem = leftoverProblem(leftover);
    if (problem) await refuse(tx, `The work failed and the connection ${problem}; it was closed`, error);
  }
}
