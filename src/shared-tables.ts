/**
 * One table every tenant reads, and who may write to it. Its rows belong to
 * no tenant, so what holds them is the caller's roles, `app.roles`, through
 * the policies `assertTenantWall` asks for (see the README).
 */
export interface SharedTable {
  /** The table's schema, by its exact name. Default `'public'`. */
  readonly schema?: string;
  /** The table's exact name, unquoted. */
  readonly name: string;
  /** Who may add rows. `'everyone'` is any caller of any tenant, with roles or none. `'triggers'` is nobody directly: only a trigger adds rows. */
  readonly insert: Allowed;
  /** Who may change rows. Empty when `insert` is `'triggers'`. */
  readonly update: readonly string[];
  /** Who may remove rows. Empty when `insert` is `'triggers'`. */
  readonly delete: readonly string[];
}

type Allowed = readonly string[] | 'everyone' | 'triggers';

/** What `assertTenantWall` is told about the service's tables. */
export interface TenantWallOptions {
  /** Every table that all tenants read and the login may write to, each once. Default none. */
  readonly sharedTables?: readonly SharedTable[];
}

/** Rejected by `assertTenantWall`, before anything is sent, when a shared table can't be checked as given. */
export class InvalidSharedTableError extends Error {
  override readonly name = 'InvalidSharedTableError' as const;
  constructor(message: string) {
    super(message);
  }
}

/** A shared table as checked: valid, with its schema filled in. */
export type CheckedSharedTable = Required<SharedTable>;

function checkedRoles(value: unknown, field: string, table: string): string[] {
  if (!Array.isArray(value)) {
    const wanted = field === 'insert' ? "a list of roles, 'everyone' or 'triggers'" : 'a list of roles';
    throw new InvalidSharedTableError(`Shared table ${table}: ${field} must be ${wanted}`);
  }
  const roles = new Set<string>();
  // Array.from, so that a hole in the list is looked at too.
  for (const role of Array.from(value as unknown[])) {
    if (typeof role !== 'string' || role === '') {
      throw new InvalidSharedTableError(`Shared table ${table}: ${field} has a role that is not a non-empty string`);
    }
    if (role.includes(',')) throw new InvalidSharedTableError(`Shared table ${table}: ${field} has a role with a comma, ${JSON.stringify(role)}`);
    if (roles.has(role)) throw new InvalidSharedTableError(`Shared table ${table}: ${field} has the role ${JSON.stringify(role)} twice`);
    roles.add(role);
  }
  return [...roles];
}

/** The shared tables with their default schema filled in, or an `InvalidSharedTableError` for the first that isn't valid. */
export function checkedSharedTables(tables: unknown): CheckedSharedTable[] {
  if (tables === undefined) return [];
  if (!Array.isArray(tables)) throw new InvalidSharedTableError('sharedTables must be a list');
  const seen = new Set<string>();
  return Array.from(tables as unknown[], (given, index) => {
    if (typeof given !== 'object' || given === null) throw new InvalidSharedTableError(`sharedTables[${index}] is not a shared table`);
    const { schema = 'public', name, insert, update, delete: remove } = given as Record<string, unknown>;
    if (typeof name !== 'string' || name === '') throw new InvalidSharedTableError(`sharedTables[${index}]: name must be a non-empty string`);
    if (typeof schema !== 'string' || schema === '') {
      throw new InvalidSharedTableError(`Shared table ${JSON.stringify(name)}: schema must be a non-empty string`);
    }
    const table = `${JSON.stringify(schema)}.${JSON.stringify(name)}`;
    if (seen.has(table)) throw new InvalidSharedTableError(`Shared table ${table}: this schema and name are given twice`);
    seen.add(table);
    const checked: CheckedSharedTable = {
      schema,
      name,
      insert: insert === 'everyone' || insert === 'triggers' ? insert : checkedRoles(insert, 'insert', table),
      update: checkedRoles(update, 'update', table),
      delete: checkedRoles(remove, 'delete', table),
    };
    for (const field of ['update', 'delete'] as const) {
      if (insert === 'triggers' && checked[field].length > 0) {
        throw new InvalidSharedTableError(`Shared table ${table}: ${field} must be an empty list when insert is 'triggers'`);
      }
    }
    return checked;
  });
}

/** A policy as the catalog has it, its expressions as `pg_get_expr` prints them. */
export interface CatalogPolicy {
  readonly name: string;
  readonly permissive: boolean;
  readonly command: 'all' | 'select' | 'insert' | 'update' | 'delete';
  /** Whether it applies to `PUBLIC`. */
  readonly everyone: boolean;
  /** Whether it applies to the table's owner and to nobody else. */
  readonly owner: boolean;
  /** The names of the roles it applies to, for people. */
  readonly to: readonly string[];
  readonly using: string | null;
  readonly check: string | null;
}

// How Postgres prints the role test, via pg_get_expr, when only pg_catalog is
// on the search_path and standard_conforming_strings is on.
const ROLE_TEST = /^\(string_to_array\(current_setting\('app\.roles'::text\), ','::text\) && ARRAY\[('(?:[^']|'')*'::text(?:, '(?:[^']|'')*'::text)*)\]\)$/;
const ROLE_LITERAL = /'((?:[^']|'')*)'::text/g;

// The same for the test that a trigger is running. A function or operator of the same name in another schema is
// printed with its schema.
const TRIGGER_TEST = '(pg_trigger_depth() > 0)';

/** Whether `expression` lets in exactly the callers `allowed` does. */
function allows(expression: string | null, allowed: Allowed): boolean {
  if (expression === null) return false;
  if (allowed === 'everyone') return expression === 'true';
  if (allowed === 'triggers') return expression === TRIGGER_TEST;
  const list = ROLE_TEST.exec(expression)?.[1];
  if (list === undefined) return false;
  const roles = Array.from(list.matchAll(ROLE_LITERAL), (literal) => literal[1]!.replaceAll("''", "'"));
  return roles.length === allowed.length && allowed.every((role) => roles.includes(role));
}

function describeAllowed(allowed: Allowed): string {
  if (allowed === 'everyone') return 'true';
  if (allowed === 'triggers') return 'pg_trigger_depth() > 0';
  const roles = allowed.map((role) => `'${role.replaceAll("'", "''")}'`).join(', ');
  return `string_to_array(current_setting('app.roles'), ',') && array[${roles}]`;
}

function describePolicy(p: CatalogPolicy): string {
  const kind = p.permissive ? 'permissive' : 'restrictive';
  const command = p.command === 'all' ? 'all commands' : p.command;
  return `${p.name} (${kind}, ${command}, to ${p.to.join(',')}): using ${p.using ?? 'none'}, with check ${p.check ?? 'none'}`;
}

/** How a shared table's policies differ from exactly those its declaration asks for, or `null` when they don't. */
export function policyDifference(table: CheckedSharedTable, policies: readonly CatalogPolicy[]): string | null {
  const wanted = [
    { command: 'select', allowed: 'everyone' },
    { command: 'insert', allowed: table.insert },
    { command: 'update', allowed: table.update },
    { command: 'delete', allowed: table.delete },
  ] as const;
  const unexpected = [...policies];
  const differences: string[] = [];
  for (const { command, allowed } of wanted) {
    // Nobody may run the command, so there is no policy for it.
    if (allowed.length === 0) continue;
    const found = unexpected.findIndex(
      (p) =>
        p.permissive &&
        p.command === command &&
        p.everyone &&
        (command === 'insert'
          ? p.using === null && allows(p.check, allowed)
          : allows(p.using, allowed) && (p.check === null || (command === 'update' && p.check === p.using))),
    );
    if (found >= 0) unexpected.splice(found, 1);
    else differences.push(`missing: for ${command} ${command === 'insert' ? 'with check' : 'using'} (${describeAllowed(allowed)})`);
  }
  if (table.insert === 'triggers') {
    // With row-level security forced, the owner needs a policy to remove rows. The table may have it.
    const own = unexpected.findIndex((p) => p.permissive && p.command === 'delete' && p.owner && p.using === 'true' && p.check === null);
    if (own >= 0) unexpected.splice(own, 1);
  }
  differences.push(...unexpected.map((p) => `should not be there: ${describePolicy(p)}`));
  return differences.length === 0 ? null : differences.join('; ');
}
