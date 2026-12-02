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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Thrown before any SQL is sent when a scope can't be set safely. */
export class InvalidTenantScopeError extends Error {
  override name = 'InvalidTenantScopeError';
}

/**
 * Thrown when the work changed the tenant, user or roles, ended the
 * transaction, or left a temporary table or WITH HOLD cursor that would
 * outlive it. The transaction is rolled back.
 */
export class TenantTransactionError extends Error {
  override name = 'TenantTransactionError';
}

interface ScopeState {
  tenant_id: string | null;
  user_id: string | null;
  roles: string | null;
  /** When the current transaction started, in seconds since the epoch to the microsecond: only a new transaction changes it. */
  xact_start: string;
  temp_tables: number;
  held_cursors: number;
}

// Sets the scope and marks the transaction by its start time, which SQL
// can't set: a COMMIT or ROLLBACK in the work, followed by anything at all,
// gives a new one.
const OPENING_SQL = `
  select set_config($1, $2, true), set_config($3, $4, true), set_config($5, $6, true),
         extract(epoch from transaction_timestamp()) as xact_start`;

// Run as the last query inside the transaction. Temporary tables are counted
// only when the session has a temporary schema, so a session that never made
// one pays nothing for the catalog read.
const CLOSING_SQL = `
  select current_setting('app.tenant_id', true) as tenant_id,
         current_setting('app.user_id', true) as user_id,
         current_setting('app.roles', true) as roles,
         extract(epoch from transaction_timestamp()) as xact_start,
         case when pg_my_temp_schema() = 0 then 0
              else (select count(*) from pg_class where relnamespace = pg_my_temp_schema()) end::int as temp_tables,
         (select count(*) from pg_cursors where is_holdable)::int as held_cursors`;

// Parsed and planned once per connection rather than once per transaction.
const PREPARED = { prepare: true, simple: false } as const;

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

/**
 * Runs `work` in one transaction confined to one tenant. The tenant, user and
 * roles are set with `set_config(..., true)`, so they last only until this
 * transaction ends and never carry over to the next one on the same
 * connection. The transaction commits when `work` resolves and rolls back
 * when it throws.
 *
 * Before it commits it checks that the three settings are still the ones it
 * set, that it is still the same transaction, and that no temporary table or
 * WITH HOLD cursor exists, since either would carry this tenant's rows to the
 * next transaction on the connection. If not, it rolls back and throws
 * `TenantTransactionError`.
 */
export async function tenantTransaction<T>(sql: Sql, scope: TenantScope, work: (tx: TransactionSql) => Promise<T>): Promise<T> {
  checkScope(scope);
  const tenantId = scope.tenantId.toLowerCase();
  const userId = scope.userId.toLowerCase();
  const roles = scope.roles.join(',');
  const mode = scope.readOnly ? 'read only' : 'read write';
  const result = await sql.begin(mode, async (tx) => {
    const [opened] = await tx.unsafe<{ xact_start: string }[]>(
      OPENING_SQL,
      [SETTINGS.tenantId, tenantId, SETTINGS.userId, userId, SETTINGS.roles, roles],
      PREPARED,
    );
    const xactStart = opened?.xact_start;
    // postgres.js queries run only when awaited; an array of them is run as sql.begin would.
    const out: unknown = work(tx);
    const value = (Array.isArray(out) ? await Promise.all(out) : await out) as T;
    const [closing] = await tx.unsafe<ScopeState[]>(CLOSING_SQL, [], PREPARED);
    const problem = scopeProblem(closing, { tenantId, userId, roles, xactStart });
    if (problem) {
      const outcome = problem === SAME_TRANSACTION
        ? 'What it wrote before and after ending the transaction is not undone'
        : 'Everything it wrote was rolled back';
      throw new TenantTransactionError(`The work left its scope: ${problem}. ${outcome}`);
    }
    return value;
  });
  return result as T;
}

const SAME_TRANSACTION = 'it is no longer the same transaction';

function scopeProblem(
  state: ScopeState | undefined,
  expected: { tenantId: string; userId: string; roles: string; xactStart: string | undefined },
): string | undefined {
  if (!state || state.xact_start !== expected.xactStart) return SAME_TRANSACTION;
  if (state.tenant_id !== expected.tenantId || state.user_id !== expected.userId || state.roles !== expected.roles) {
    return 'the tenant, user or roles are not the ones set';
  }
  if (state.temp_tables !== 0) return 'a temporary table exists, which would outlive the transaction';
  if (state.held_cursors !== 0) return 'a WITH HOLD cursor is open, which would outlive the transaction';
  return undefined;
}
