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
 * it throws.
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
  const result = await sql.begin(mode, async (tx) => {
    await tx`
      select
        set_config(${SETTINGS.tenantId}, ${tenantId}, true),
        set_config(${SETTINGS.userId}, ${userId}, true),
        set_config(${SETTINGS.roles}, ${roles}, true)
    `;
    return work(tx);
  });
  return result as T;
}
