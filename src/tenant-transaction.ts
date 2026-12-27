import type { Sql, TransactionSql } from 'postgres';

/** The transaction-local settings every tenant transaction sets. Policies read them with `current_setting`. */
export const SETTINGS = {
  tenantId: 'app.tenant_id',
  userId: 'app.user_id',
  roles: 'app.roles',
} as const;

/** What one tenant transaction is confined to. */
export interface TenantScope {
  /** The tenant's UUID: 32 hex digits in the 8-4-4-4-12 form, any case, any version. */
  readonly tenantId: string;
  /** The user's UUID, in the same form as `tenantId`. */
  readonly userId: string;
  /** The user's roles in the tenant, each a non-empty string with no comma. May be empty. */
  readonly roles: readonly string[];
  /** Open the transaction read-only. Default `false`. */
  readonly readOnly?: boolean;
  /**
   * The schemas unqualified names resolve in, in order. At least one, each a
   * non-empty string; none may start with `pg_`. Default `['public']`.
   */
  readonly schemas?: readonly string[];
}

/** Why `tenantTransaction` refused work it had run. When more than one applies, the first in this order. */
export type TenantTransactionFailure = 'transaction_ended' | 'scope_changed' | 'temporary_table_left' | 'held_cursor_left';

const FAILURE_TEXT: Record<TenantTransactionFailure, string> = {
  transaction_ended:
    'the work ended its transaction itself (COMMIT or ROLLBACK). What it wrote before and after is not undone',
  scope_changed: 'app.tenant_id, app.user_id or app.roles no longer holds the value set. Everything the work wrote was rolled back',
  temporary_table_left:
    'a temporary table exists in the session, which the next caller given the connection could read. Everything the work wrote was rolled back',
  held_cursor_left:
    'a WITH HOLD cursor is open, which the next caller given the connection could fetch from. Everything the work wrote was rolled back',
};

/** Rejected by `tenantTransaction`, before anything is sent, when the scope can't be set safely. The message names the field. */
export class InvalidTenantScopeError extends Error {
  override readonly name = 'InvalidTenantScopeError' as const;
  constructor(message: string) {
    super(message);
  }
}

/** Rejected by `tenantTransaction` when the work left its scope. Rolled back, except as `transaction_ended` says. */
export class TenantTransactionError extends Error {
  override readonly name = 'TenantTransactionError' as const;
  readonly reason: TenantTransactionFailure;
  constructor(reason: TenantTransactionFailure, message?: string) {
    super(message ?? `The work left its scope (${reason}): ${FAILURE_TEXT[reason]}`);
    this.reason = reason;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_SCHEMAS: readonly string[] = ['public'];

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
      throw new InvalidTenantScopeError('roles: each role must be a non-empty string without commas');
    }
  }
  if (scope.readOnly !== undefined && typeof scope.readOnly !== 'boolean') {
    throw new InvalidTenantScopeError('readOnly must be a boolean');
  }
  if (scope.schemas !== undefined) {
    if (!Array.isArray(scope.schemas) || scope.schemas.length === 0) {
      throw new InvalidTenantScopeError('schemas must be an array naming at least one schema');
    }
    for (const schema of scope.schemas) {
      if (typeof schema !== 'string' || schema.length === 0 || schema.startsWith('pg_')) {
        throw new InvalidTenantScopeError('schemas: each schema must be a non-empty string that does not start with pg_');
      }
    }
  }
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

// The transaction's first statement. Every name is schema-qualified because it
// is parsed under whatever search_path an earlier client left on the
// connection. It resets the role, pins the search_path, sets the scope, and
// marks the transaction by its start time, which SQL can't set: a COMMIT or
// ROLLBACK in the work, followed by anything at all, gives a new one.
const OPENING_SQL = `
  select pg_catalog.set_config('role', 'none', true),
         pg_catalog.set_config('search_path', $1, true),
         pg_catalog.set_config('${SETTINGS.tenantId}', $2, true),
         pg_catalog.set_config('${SETTINGS.userId}', $3, true),
         pg_catalog.set_config('${SETTINGS.roles}', $4, true),
         extract(epoch from pg_catalog.transaction_timestamp()) as xact_start`;

// Run as the last query inside the transaction. Temporary tables are counted
// only when the session has a temporary schema, so a session that never made
// one pays nothing for the catalog read.
const CLOSING_SQL = `
  select pg_catalog.current_setting('${SETTINGS.tenantId}', true) as tenant_id,
         pg_catalog.current_setting('${SETTINGS.userId}', true) as user_id,
         pg_catalog.current_setting('${SETTINGS.roles}', true) as roles,
         extract(epoch from pg_catalog.transaction_timestamp()) as xact_start,
         case when pg_catalog.pg_my_temp_schema() = 0 then 0
              else (select pg_catalog.count(*) from pg_catalog.pg_class c
                    where c.relnamespace = pg_catalog.pg_my_temp_schema() and c.relkind in ('r', 'p')) end::int as temp_tables,
         (select pg_catalog.count(*) from pg_catalog.pg_cursors c where c.is_holdable)::int as held_cursors`;

// Parsed and planned once per connection rather than once per transaction.
const PREPARED = { prepare: true, simple: false } as const;

interface ClosingState {
  tenant_id: string | null;
  user_id: string | null;
  roles: string | null;
  /** When the current transaction started, in seconds since the epoch to the microsecond. */
  xact_start: string;
  temp_tables: number;
  held_cursors: number;
}

interface Opened {
  tenantId: string;
  userId: string;
  roles: string;
  xactStart: string | undefined;
}

function failure(state: ClosingState | undefined, opened: Opened): TenantTransactionFailure | undefined {
  if (!state || state.xact_start !== opened.xactStart) return 'transaction_ended';
  if (state.tenant_id !== opened.tenantId || state.user_id !== opened.userId || state.roles !== opened.roles) return 'scope_changed';
  if (state.temp_tables !== 0) return 'temporary_table_left';
  if (state.held_cursors !== 0) return 'held_cursor_left';
  return undefined;
}

/**
 * Runs `work` in one new transaction confined to one tenant, user and set of
 * roles, and resolves to what `work` resolves to.
 *
 * Its first statement sets, all transaction-local: the three `SETTINGS`,
 * `search_path` (the scope's schemas, each quoted, then `pg_temp`) and
 * `role = none`. So nothing an earlier client left on the connection applies
 * to `work`, and no temporary table is found by an unqualified name before a
 * real one.
 *
 * When `work` resolves it checks, inside the transaction, that it is still
 * the same transaction, that the three settings still hold the values set,
 * and that no temporary table or `WITH HOLD` cursor exists. If so it commits;
 * otherwise it rolls back and rejects with `TenantTransactionError`. When
 * `work` rejects, it rolls back and rejects with `work`'s error.
 */
export async function tenantTransaction<T>(sql: Sql, scope: TenantScope, work: (tx: TransactionSql) => Promise<T>): Promise<T> {
  checkScope(scope);
  const tenantId = scope.tenantId.toLowerCase();
  const userId = scope.userId.toLowerCase();
  const roles = scope.roles.join(',');
  const searchPath = [...(scope.schemas ?? DEFAULT_SCHEMAS).map(quoteIdentifier), 'pg_temp'].join(', ');
  // What the callback below threw. postgres.js replaces a 25P02 error thrown
  // from it (the work's own, or the closing check's when a query in the work
  // left the transaction aborted) with the error of the earlier failed query,
  // which the work had caught. The caller gets the one thrown.
  let thrown: { error: unknown } | undefined;
  try {
    const result = await sql.begin(scope.readOnly ? 'read only' : 'read write', async (tx) => {
      try {
        const [opened] = await tx.unsafe<{ xact_start: string }[]>(OPENING_SQL, [searchPath, tenantId, userId, roles], PREPARED);
        const client = guardClientEnd(tx);
        // postgres.js queries run only when awaited; an array of them is run as sql.begin would.
        const out: unknown = work(tx);
        const value = (Array.isArray(out) ? await Promise.all(out) : await out) as T;
        if (client.ended()) throw new TenantTransactionError('transaction_ended');
        client.refuseRollback();
        const [closing] = await tx.unsafe<ClosingState[]>(CLOSING_SQL, [], PREPARED);
        const reason = failure(closing, { tenantId, userId, roles, xactStart: opened?.xact_start });
        if (reason) throw new TenantTransactionError(reason);
        return value;
      } catch (error) {
        thrown = { error };
        throw error;
      }
    });
    return result as T;
  } catch (error) {
    throw thrown ? thrown.error : error;
  }
}

/**
 * postgres.js gives a transaction two ways to end other than by SQL, which the
 * closing check can't see. `tx.rollback()` rolls back at once: it still does,
 * and `ended` then says so, for `transaction_ended`. Once `refuseRollback` is
 * called, it is refused instead: one the work forgot to wait for could
 * otherwise come after the closing check, and postgres.js would resolve as if
 * it had committed.
 * `tx.prepare()` makes postgres.js run `PREPARE TRANSACTION` in place of
 * `COMMIT`, so nothing would be committed: it is refused.
 */
function guardClientEnd(tx: TransactionSql): { ended: () => boolean; refuseRollback: () => void } {
  const client = tx as unknown as { rollback?: () => unknown; prepare?: (name: string) => void };
  let ended = false;
  let refused = false;
  const rollback = client.rollback;
  if (typeof rollback === 'function') {
    client.rollback = () => {
      if (refused) {
        const refusal = Promise.reject(Object.assign(new Error('The work has resolved, so its transaction can no longer be rolled back'), { code: 'UNSAFE_TRANSACTION' }));
        // Nobody may be waiting for it, and that must not end the process.
        refusal.catch(() => {});
        return refusal;
      }
      ended = true;
      return rollback();
    };
  }
  client.prepare = () => {
    throw new Error('A tenant transaction can not be prepared for a two-phase commit');
  };
  return { ended: () => ended, refuseRollback: () => void (refused = true) };
}
