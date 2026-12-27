// https://github.com/clarabstract/spec-component/blob/v0.3/references/library.md

import type { Sql, TransactionSql } from 'postgres';

/**
 * The names of the transaction-local settings every tenant
 * transaction sets, for policies to read with `current_setting`.
 *
 * - `app.tenant_id`: the tenant's UUID, lower case.
 * - `app.user_id`: the user's UUID, lower case.
 * - `app.roles`: the user's roles in the tenant, joined with
 *   commas in the order given, or `''` when there are none.
 *   `string_to_array(current_setting('app.roles'), ',')` gives
 *   them back.
 *
 * Inside `tenantTransaction` all three are always set. Outside it,
 * once `assertTenantWall` has passed, each is undefined or `''`
 * (a connection that has run a tenant transaction keeps them
 * defined but empty), unless work set one at session level, which
 * handlers are trusted not to. Undefined or `''`,
 * `current_setting('app.tenant_id')::uuid` raises an error, so the
 * tenant policy fails rather than match a tenant.
 *
 * @spec(partly: "framework-runtime:requirements.tenancy.caller-in-transaction")
 * The rest is the caller's: opening every operation's transaction
 * with `tenantTransaction`, and writing any finer policy.
 */
export declare const SETTINGS: {
  readonly tenantId: 'app.tenant_id';
  readonly userId: 'app.user_id';
  readonly roles: 'app.roles';
};

/** What one tenant transaction is confined to. */
export interface TenantScope {
  /**
   * The tenant's UUID: 32 hex digits in the 8-4-4-4-12 form, any
   * case, any version.
   */
  readonly tenantId: string;
  /** The user's UUID, in the same form as `tenantId`. */
  readonly userId: string;
  /**
   * The user's roles in the tenant, each a non-empty string with
   * no comma. May be empty.
   */
  readonly roles: readonly string[];
  /**
   * Open the transaction read-only. Default `false`.
   */
  readonly readOnly?: boolean;
  /**
   * The schemas unqualified names resolve in, in order. At least
   * one, each a non-empty string; none may start with `pg_`. Each
   * is quoted as an identifier in `search_path`, so a name means
   * exactly that schema. Default `['public']`. A schema that
   * doesn't exist is skipped, as Postgres skips it.
   */
  readonly schemas?: readonly string[];
}

/**
 * Why `tenantTransaction` refused work it had run:
 *
 * - `transaction_ended`: the work ended the transaction itself
 *   (`COMMIT` or `ROLLBACK`, or postgres.js's `tx.rollback()`).
 *   What it wrote before and after is not undone.
 * - `scope_changed`: `app.tenant_id`, `app.user_id` or `app.roles`
 *   no longer holds the value set.
 * - `temporary_table_left`: a temporary table exists in the
 *   session, even one made `ON COMMIT DROP`.
 * - `held_cursor_left`: a `WITH HOLD` cursor is open.
 *
 * When more than one applies, the reason is the first in this
 * list.
 */
export type TenantTransactionFailure =
  | 'transaction_ended'
  | 'scope_changed'
  | 'temporary_table_left'
  | 'held_cursor_left';

/**
 * Runs `work` in one new transaction confined to one tenant, user
 * and set of roles, and resolves to what `work` resolves to.
 *
 * It takes a connection from `sql` and opens `BEGIN READ ONLY`
 * when `scope.readOnly` is true, else `BEGIN READ WRITE`. Its
 * first statement, before any of `work`'s, sets these with
 * `set_config(..., true)`, so none outlives the transaction:
 *
 * - the three `SETTINGS`, as described there;
 * - `search_path` to `scope.schemas` in order, each quoted as an
 *   identifier, then `pg_temp`;
 * - `role` to `none`, so `work` runs as the login itself
 *   (`session_user`), the login `assertTenantWall` checked,
 *   whatever `SET ROLE` an earlier client left on the connection.
 *
 * So nothing an earlier transaction or session left on the
 * connection, such as a session `search_path`, role or `app.*`
 * value, applies to `work`, and no temporary table is found by an
 * unqualified name before a real one.
 *
 * Read-only: Postgres refuses any change to a table, a sequence
 * or the schema, and `work` can't make the transaction read-write
 * again, because a query has already run in it. This holds only
 * while the transaction lasts: anything `work` runs after its own
 * `COMMIT` or `ROLLBACK` is outside the guard (see
 * `transaction_ended`).
 *
 * `work` gets the transaction as `tx` and must send its queries
 * through it. A query on `sql` runs on another connection, outside
 * this transaction, with no tenant set.
 *
 * When `work` resolves, it checks, inside the transaction, that
 * it is still the same transaction, that the three settings still
 * hold the values set, and that no temporary table or `WITH HOLD`
 * cursor exists, since either would carry rows to the next caller
 * given the connection. If so it commits; otherwise it rolls back
 * and rejects with `TenantTransactionError`. When `work` rejects,
 * it rolls back and rejects with `work`'s error, unchanged. When
 * `work` resolves but a query in it failed, leaving the
 * transaction aborted, it rolls back and rejects with the error
 * Postgres gives the closing check (`25P02`, a postgres.js
 * `PostgresError`). It never commits after a query in `work`
 * failed: work that caught the error and recovered with its own
 * `SAVEPOINT` SQL is rolled back and rejected with the caught
 * error. To recover from a failed query and go on, use
 * `tx.savepoint()`.
 *
 * A `tx.rollback()` called after `work` has resolved is refused with
 * the code `UNSAFE_TRANSACTION` and changes nothing.
 *
 * `tx.prepare()` throws: a tenant transaction can't be prepared
 * for a two-phase commit.
 *
 * Safe to call concurrently: each call holds its own connection
 * until it ends. It works on a direct connection and through a
 * pooler in session or transaction mode, provided the pooler
 * supports protocol-level prepared statements.
 *
 * @spec(partly: "framework-runtime:requirements.tenancy.one-tenant-per-operation")
 * @spec(partly: "framework-runtime:requirements.tenancy.caller-in-transaction")
 * @spec(partly: "framework-runtime:requirements.transactions.reads-cannot-write")
 * The rest is the caller's: running every operation's work in a
 * tenant transaction with the tenant its request is for, read-only
 * for every query, and refusing to serve until `assertTenantWall`
 * passes on the database these transactions use.
 *
 * @throws {InvalidTenantScopeError} `scope` is not valid, as
 *   `TenantScope` describes. Nothing is sent.
 * @throws {TenantTransactionError} The work left its scope, as
 *   `TenantTransactionFailure` describes. Rolled back, except
 *   for what `transaction_ended` says is not undone.
 */
export declare function tenantTransaction<T>(
  sql: Sql,
  scope: TenantScope,
  work: (tx: TransactionSql) => Promise<T>,
): Promise<T>;

/**
 * Rejected by `tenantTransaction`, before anything is sent, when
 * the scope can't be set safely. The message names the field.
 *
 * @spec(partly: "framework-runtime:requirements.tenancy.one-tenant-per-operation")
 * Deciding the tenant is the caller's.
 */
export declare class InvalidTenantScopeError extends Error {
  constructor(message: string);
  readonly name: 'InvalidTenantScopeError';
}

/**
 * Rejected by `tenantTransaction` when the work left its scope.
 * The transaction was rolled back, except as `transaction_ended`
 * says. The message says what was found.
 *
 * @spec(partly: "framework-runtime:requirements.tenancy.caller-in-transaction")
 * Treating it as a failed operation is the caller's.
 */
export declare class TenantTransactionError extends Error {
  /** `message` defaults to a sentence naming the reason. */
  constructor(reason: TenantTransactionFailure, message?: string);
  readonly name: 'TenantTransactionError';
  readonly reason: TenantTransactionFailure;
}

/**
 * Each way the tenant wall can be missing or switched off. The
 * check's subjects:
 *
 * - The login is `session_user`. Its roles are the login and
 *   every role it is a member of, directly or indirectly, whether
 *   or not it inherits that role's rights or can `SET ROLE` to it.
 *   A role holds a privilege when it was granted to it, to
 *   `PUBLIC`, or it owns the object.
 * - A tenant table is an ordinary, partitioned or foreign table
 *   with a `tenant_id` column in any schema but `pg_catalog`,
 *   `information_schema`, and the TOAST and temporary schemas,
 *   and every
 *   partition and inheritance child of one, in any schema. A
 *   foreign table can't have row-level security, so one is always
 *   reported, at least as `rls_not_enabled`.
 * - The tenant policy is a restrictive policy for all commands
 *   and all roles (`PUBLIC`) whose `USING` is
 *   `tenant_id = current_setting('app.tenant_id')::uuid`, with no
 *   `WITH CHECK` or the same one.
 *
 * Kind `login`:
 *
 * - `login_role_switched`: `current_user` is not `session_user`.
 *   Object: `session_user`. Detail: `current_user`.
 * - `login_is_superuser`: object: the login.
 * - `login_bypasses_rls`: the login has `BYPASSRLS`. Object: it.
 * - `login_can_become_privileged_role`: one of its roles other
 *   than itself is a superuser or has `BYPASSRLS`. Object: that
 *   role.
 * - `login_owns_or_is_member_of_owner`: one of its roles owns a
 *   tenant table. Object: the table. Detail: the owner.
 * - `login_can_truncate_tenant_table`: one of its roles holds
 *   `TRUNCATE` on a tenant table. Object: the table. Detail: the
 *   roles.
 * - `login_can_create_temporary_tables`: one of its roles holds
 *   `TEMPORARY` on the current database. Object: the database.
 *   Detail: the roles.
 * - `login_can_create_schema`: one of its roles holds `CREATE` on
 *   the current database, so it could make a schema and tables in
 *   it. Object: the database. Detail: the roles.
 * - `login_can_create_in_schema`: one of its roles holds `CREATE`
 *   on any schema of the database. Object: the schema. Detail:
 *   the roles.
 * - `login_has_app_setting_default`: an `ALTER ROLE` or
 *   `ALTER DATABASE` default for an `app.*` setting applies to
 *   one of its roles in this database. Object:
 *   `<database or 'all databases'> / <role or 'all roles'>`.
 * - `session_has_app_setting`: one of the three `SETTINGS` has a
 *   non-empty value in the session. Object: the setting.
 *
 * Kind `table`:
 *
 * - `rls_not_enabled`, `rls_not_forced`: on a tenant table.
 * - `tenant_id_not_uuid`: detail: its type.
 * - `no_restrictive_tenant_wall`: a tenant table lacks the tenant
 *   policy. Detail: the policies it has.
 * - `primary_key_without_tenant`: the primary key leaves out
 *   `tenant_id`, or there is none. Detail: its columns.
 * - `unique_without_tenant`, `unique_index_without_tenant`: a
 *   unique constraint or index has no `tenant_id` key column (an
 *   `INCLUDE` column doesn't count). Object: `<table>.<name>`.
 * - `exclusion_without_tenant`: an exclusion constraint doesn't
 *   compare `tenant_id` with `=`. Object: `<table>.<name>`.
 * - `foreign_key_without_tenant`: a tenant table's foreign key to
 *   a tenant table doesn't map `tenant_id` to `tenant_id`.
 *   Object: `<table>.<name>`.
 * - `global_table_references_tenant_table`: a table that is not a
 *   tenant table has a foreign key to one. Object:
 *   `<table>.<name>`.
 * - `global_table_inherited_by_tenant_table`: a table with no
 *   `tenant_id` is an inheritance ancestor of a tenant table.
 *   Object: it. Detail: the tenant tables.
 * - `view_without_security_invoker`: a view reaches a tenant table
 *   at any depth without `security_invoker`. Object: the view.
 * - `materialized_view_over_tenant_table`: one reaches a tenant
 *   table at any depth. Object: it.
 * - `server_version_unsupported`: the server is older than
 *   PostgreSQL 15. Object: its version. Nothing else is checked.
 *
 * A table, view or schema is named schema-qualified, each part
 * quoted only where Postgres would quote it. `<name>` is the
 * constraint's or index's own name.
 */
export type WallCheck =
  | 'login_role_switched'
  | 'login_is_superuser'
  | 'login_bypasses_rls'
  | 'login_can_become_privileged_role'
  | 'login_owns_or_is_member_of_owner'
  | 'login_can_truncate_tenant_table'
  | 'login_can_create_temporary_tables'
  | 'login_can_create_schema'
  | 'login_can_create_in_schema'
  | 'login_has_app_setting_default'
  | 'session_has_app_setting'
  | 'rls_not_enabled'
  | 'rls_not_forced'
  | 'tenant_id_not_uuid'
  | 'no_restrictive_tenant_wall'
  | 'primary_key_without_tenant'
  | 'unique_without_tenant'
  | 'unique_index_without_tenant'
  | 'exclusion_without_tenant'
  | 'foreign_key_without_tenant'
  | 'global_table_references_tenant_table'
  | 'global_table_inherited_by_tenant_table'
  | 'view_without_security_invoker'
  | 'materialized_view_over_tenant_table'
  | 'server_version_unsupported';

/** One gap in the tenant wall. */
export interface WallGap {
  readonly check: WallCheck;
  /** As `WallCheck` groups the checks. */
  readonly kind: 'login' | 'table';
  /** What it's about, as `WallCheck` says for each check. */
  readonly object: string;
  /**
   * More about what was found, where `WallCheck` names some, else
   * `null`. Written for people; don't parse it.
   */
  readonly detail: string | null;
  /**
   * `<object>: <what is wrong>`, then ` (<detail>)` when there is
   * a detail. The sentence is written for people and may change;
   * match on `check`.
   */
  readonly message: string;
}

/**
 * Checks, from the catalog, that every tenant table is walled off
 * by tenant and that the login can't see past the wall or make a
 * table, a temporary one included. Resolves when there is no gap;
 * rejects with `TenantWallError` naming every gap found, as
 * `WallCheck` lists them, when there is any.
 *
 * Run it as the login the service serves with, at startup, before
 * serving anything. It runs every check in one read-only
 * transaction on one connection of `sql`, names catalog objects by
 * schema or OID, and so doesn't depend on the session's
 * `search_path` or on temporary objects. It works on a direct
 * connection or through a pooler. It checks whatever database and
 * login that connection reaches; proving that's the database and
 * login the service's transactions use is the caller's.
 *
 * For example, a database passes when every table with `tenant_id`
 * has row-level security enabled and forced, `tenant_id uuid` in
 * every key, and this policy beside the permissive ones that let
 * rows through:
 *
 *     create policy <name> on <table> as restrictive for all
 *       to public
 *       using (tenant_id = current_setting('app.tenant_id')::uuid);
 *
 * and the login owns nothing, holds no `TRUNCATE` on a tenant
 * table and no `CREATE` on the database or on any schema, and
 * `TEMPORARY` on the database has been revoked from `PUBLIC`.
 *
 * @spec(partly: "framework-runtime:requirements.tenancy.unguarded-table-refused")
 * @spec(partly: "framework-runtime:requirements.tenancy.privileged-login-refused")
 * @spec(partly: "framework-runtime:requirements.tenancy.one-tenant-per-operation")
 * The rest is the caller's: running it before serving, on the
 * database and login the service's transactions use, and refusing
 * to start when it rejects.
 *
 * Function bodies, `SECURITY DEFINER` functions and rules aren't
 * checked: they get round the forced policy only when a superuser
 * or a `BYPASSRLS` role owns them and the author chose definer
 * rights, unlike a view, which runs as its owner by default.
 *
 * @throws {TenantWallError} There is at least one gap.
 */
export declare function assertTenantWall(sql: Sql): Promise<void>;

/**
 * Rejected by `assertTenantWall` when the wall has a gap. Its
 * message is `The tenant wall has <n> gaps, checked as login
 * <login>:` (`1 gap` for one), then each gap's `message` on a
 * line of its own after `- `, in `gaps` order.
 *
 * @spec(partly: "framework-runtime:requirements.tenancy.unguarded-table-refused")
 * @spec(partly: "framework-runtime:requirements.tenancy.privileged-login-refused")
 * Refusing to start, and showing the message, is the caller's.
 */
export declare class TenantWallError extends Error {
  /** The message is made from `login` and `gaps`, as above. */
  constructor(login: string, gaps: readonly WallGap[]);
  readonly name: 'TenantWallError';
  /**
   * The `session_user` the check ran as. Every `login` gap is about
   * this login or a role it is a member of.
   */
  readonly login: string;
  /**
   * Every gap found, at least one, sorted by `check` and then by
   * `object`, each compared as JavaScript's default sort does.
   */
  readonly gaps: readonly WallGap[];
}
