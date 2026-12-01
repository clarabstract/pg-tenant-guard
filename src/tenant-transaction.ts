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
 * Thrown, and the transaction rolled back, when a transaction is no longer
 * confined to its scope: the work changed a setting or ended the transaction,
 * or the connection holds temporary tables, which outlive the transaction and
 * would carry one tenant's rows to the next transaction on that connection.
 */
export class TenantTransactionError extends Error {
  override name = 'TenantTransactionError';
}

interface ScopeState {
  tenant_id: string | null;
  user_id: string | null;
  roles: string | null;
  temp_relations: number;
}

// Everything is schema-qualified so that a function of the same name earlier
// on the login's search_path can't answer instead.
// Run as the last query inside the transaction; the work's changes roll back if it fails.
const STATE_SQL = `
  select pg_catalog.current_setting('app.tenant_id', true) as tenant_id,
         pg_catalog.current_setting('app.user_id', true) as user_id,
         pg_catalog.current_setting('app.roles', true) as roles,
         (select pg_catalog.count(*) from pg_catalog.pg_class where relnamespace OPERATOR(pg_catalog.=) pg_catalog.pg_my_temp_schema())::int as temp_relations`;

function checkState(state: ScopeState | undefined, expected: { tenantId: string; userId: string; roles: string }, when: string): void {
  if (!state) throw new TenantTransactionError(`Could not read the transaction's scope ${when}`);
  if (state.temp_relations > 0) {
    throw new TenantTransactionError(`The connection holds temporary tables ${when}; they would outlive the transaction`);
  }
  if (state.tenant_id !== expected.tenantId || state.user_id !== expected.userId || state.roles !== expected.roles) {
    throw new TenantTransactionError(`The tenant, user or roles changed ${when}, or the transaction ended early`);
  }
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

/**
 * Runs `work` in one transaction confined to one tenant. The tenant, user and
 * roles are set with `set_config(..., true)`, so they last only until this
 * transaction ends and never carry over to the next one on the same
 * connection. The transaction commits when `work` resolves and rolls back when
 * it throws. Before it commits, it checks that the settings are still the
 * scope's and that the connection holds no temporary tables, and throws a
 * `TenantTransactionError` (rolling back) if not.
 */
export async function tenantTransaction<T>(
  sql: Sql,
  scope: TenantScope,
  work: (tx: TransactionSql) => Promise<T>,
): Promise<T> {
  checkScope(scope);
  const tenantId = scope.tenantId.toLowerCase();
  const userId = scope.userId.toLowerCase();
  const roles = scope.roles.join(',');
  const mode = scope.readOnly ? 'read only' : 'read write';
  const expected = { tenantId, userId, roles };
  const result = await sql.begin(mode, async (tx) => {
    const [started] = await tx<ScopeState[]>`
      select
        pg_catalog.set_config(${SETTINGS.tenantId}, ${tenantId}, true) as tenant_id,
        pg_catalog.set_config(${SETTINGS.userId}, ${userId}, true) as user_id,
        pg_catalog.set_config(${SETTINGS.roles}, ${roles}, true) as roles,
        (select pg_catalog.count(*) from pg_catalog.pg_class where relnamespace OPERATOR(pg_catalog.=) pg_catalog.pg_my_temp_schema())::int as temp_relations
    `;
    checkState(started, expected, 'before the work ran');
    // postgres.js queries run only when awaited; an array of them is run as sql.begin would.
    const out: unknown = work(tx);
    const value = (Array.isArray(out) ? await Promise.all(out) : await out) as T;
    const [ended] = await tx.unsafe<ScopeState[]>(STATE_SQL);
    checkState(ended, expected, 'during the work');
    return value;
  });
  return result as T;
}
