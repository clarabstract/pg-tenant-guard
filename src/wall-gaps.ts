import type { Sql } from 'postgres';

/** One way the tenant wall is missing or switched off. */
export interface WallGap {
  /** What failed, such as `rls_not_forced` or `login_bypasses_rls`. */
  check: WallCheck;
  /** `login` when it's about the login the check ran as; `table` for anything else (tables, views, the server's version). */
  kind: 'table' | 'login';
  /** The table, constraint, view or role it concerns. */
  object: string;
  /** What was found, where there's more to say than the check's name. */
  detail: string | null;
  /** One sentence naming the object and the gap. */
  message: string;
}

export type WallCheck = keyof typeof CHECK_TEXT;

const CHECK_TEXT = {
  rls_not_enabled: 'row-level security is not enabled',
  rls_not_forced: 'row-level security is not forced, so the table owner skips it',
  tenant_id_not_uuid: 'tenant_id is not of type uuid',
  no_restrictive_tenant_wall:
    "no restrictive policy for all commands and all roles compares tenant_id with current_setting('app.tenant_id')::uuid for both reads and writes",
  primary_key_without_tenant: 'the primary key does not include tenant_id',
  unique_without_tenant: 'a unique constraint does not include tenant_id',
  unique_index_without_tenant: 'a unique index does not include tenant_id',
  exclusion_without_tenant: 'an exclusion constraint does not compare tenant_id with =',
  foreign_key_without_tenant: 'a foreign key to a tenant table does not map tenant_id to tenant_id',
  global_table_references_tenant_table: 'a table with no tenant_id references a tenant table',
  global_table_inherited_by_tenant_table:
    "a table with no tenant_id is an inheritance parent of a tenant table, so reading it returns every tenant's rows",
  view_without_security_invoker: "a view over a tenant table runs with its owner's rights (no security_invoker)",
  materialized_view_over_tenant_table: 'a materialized view built over a tenant table keeps tenant rows outside row-level security',
  login_is_superuser: 'the login is a superuser, which skips row-level security',
  login_bypasses_rls: 'the login has BYPASSRLS',
  login_can_become_privileged_role: 'the login belongs to a role that is a superuser or has BYPASSRLS',
  login_owns_or_is_member_of_owner: 'the login owns this tenant table, or belongs to the role that does',
  login_can_truncate_tenant_table: 'the login, or a role it can become, may TRUNCATE this tenant table, which empties it for every tenant',
  login_has_app_setting_default: 'an app.* setting has a default that applies to the login, which would stand in for a missing one',
  session_has_app_setting: 'the session already has an app.* setting outside any transaction, which would stand in for a missing one',
  server_version_unsupported: 'the guard needs PostgreSQL 15 or later, and this server is older; nothing else was checked',
} as const;

const LOGIN_CHECKS = new Set<string>([
  'login_is_superuser',
  'login_bypasses_rls',
  'login_can_become_privileged_role',
  'login_owns_or_is_member_of_owner',
  'login_can_truncate_tenant_table',
  'login_has_app_setting_default',
  'session_has_app_setting',
]);

/** The oldest server the guard runs on, as `server_version_num`: 15 (`security_invoker` views). */
export const MIN_SERVER_VERSION_NUM = 150000;

/** The policy text Postgres prints for the one accepted wall, via `pg_get_expr`. */
export const WALL_EXPRESSION = "(tenant_id = (current_setting('app.tenant_id'::text))::uuid)";

// A tenant table is any ordinary or partitioned table with a tenant_id column
// in the schemas checked, and every partition or inheritance child of one,
// whatever its schema. $1 is the list of schemas to check, or null for every
// non-system schema.
// Based on STARTUP_CHECK_SQL in runtime-spikes/local-postgres/lib/checks.js.
const WALL_GAPS_SQL = `
with recursive
has_tenant (oid) as (
  select c.oid
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p')
    and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\\_toast%'
    and ($1::text[] is null or n.nspname = any ($1::text[]))
    and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
  union
  select i.inhrelid from pg_inherits i join has_tenant h on i.inhparent = h.oid
),
tenant_table as (
  select c.oid, c.oid::regclass::text as name, c.relrowsecurity, c.relforcerowsecurity, c.relowner,
         (select a.atttypid from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped) as tenant_type
  from pg_class c
  where c.oid in (select oid from has_tenant) and c.relkind in ('r', 'p')
),
wall as (
  select p.polrelid, pg_get_expr(p.polqual, p.polrelid) as using_expr, pg_get_expr(p.polwithcheck, p.polrelid) as check_expr
  from pg_policy p
  where not p.polpermissive and p.polcmd = '*' and p.polroles = '{0}'
),
key_col as (
  select con.oid, con.conname, con.contype, con.conrelid, con.confrelid,
         array_agg(a.attname order by k.ord) as cols,
         array_agg(fa.attname order by k.ord) filter (where con.contype = 'f') as ref_cols,
         array_agg(op.oprname order by k.ord) filter (where con.contype = 'x') as ops
  from pg_constraint con
  cross join lateral unnest(con.conkey) with ordinality k(attnum, ord)
  join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum
  left join pg_attribute fa on con.contype = 'f' and fa.attrelid = con.confrelid and fa.attnum = con.confkey[k.ord]
  left join pg_operator op on con.contype = 'x' and op.oid = con.conexclop[k.ord]
  where con.contype in ('p', 'u', 'f', 'x') and con.conrelid in (select oid from tenant_table)
  group by con.oid, con.conname, con.contype, con.conrelid, con.confrelid
),
-- Key columns only: an INCLUDE column doesn't make the index unique per tenant.
unique_index as (
  select i.indexrelid, i.indrelid, i.indexrelid::regclass::text as name,
         array(select a.attname from generate_series(0, i.indnkeyatts - 1) n
               join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[n]) as cols
  from pg_index i
  where i.indisunique and i.indrelid in (select oid from tenant_table)
    and not exists (select 1 from pg_constraint con where con.conindid = i.indexrelid)
),
view_dep (view_oid, base_oid) as (
  select distinct r.ev_class, d.refobjid
  from pg_depend d
  join pg_rewrite r on r.oid = d.objid
  where d.classid = 'pg_rewrite'::regclass and d.refclassid = 'pg_class'::regclass and r.ev_class <> d.refobjid
),
-- Views and materialized views that reach a tenant table, at any depth.
over_tenant (view_oid) as (
  select view_oid from view_dep where base_oid in (select oid from tenant_table)
  union
  select vd.view_oid from view_dep vd join over_tenant o on vd.base_oid = o.view_oid
),
ancestor (oid, tenant_oid) as (
  select i.inhparent, i.inhrelid from pg_inherits i where i.inhrelid in (select oid from tenant_table)
  union
  select i.inhparent, a.tenant_oid from pg_inherits i join ancestor a on i.inhrelid = a.oid
),
login as (
  select r.oid, r.rolname, r.rolsuper, r.rolbypassrls
  from pg_roles r
  where r.rolname = session_user or r.rolname = current_user
),
problem (check_name, object, detail) as (
  select 'rls_not_enabled', name, null from tenant_table where not relrowsecurity
  union all
  select 'rls_not_forced', name, null from tenant_table where not relforcerowsecurity
  union all
  select 'no_restrictive_tenant_wall', t.name,
         coalesce((select string_agg(format('%s (%s, %s): using %s, with check %s', p.polname,
                                            case when p.polpermissive then 'permissive' else 'restrictive' end,
                                            case p.polcmd when '*' then 'all commands' when 'r' then 'select' when 'a' then 'insert'
                                                          when 'w' then 'update' when 'd' then 'delete' end,
                                            coalesce(pg_get_expr(p.polqual, p.polrelid), 'none'),
                                            coalesce(pg_get_expr(p.polwithcheck, p.polrelid), 'none')), '; ')
                   from pg_policy p where p.polrelid = t.oid), 'no policies')
  from tenant_table t
  where not exists (
    select 1 from wall w where w.polrelid = t.oid
      and w.using_expr = '${WALL_EXPRESSION.replaceAll("'", "''")}'
      and (w.check_expr is null or w.check_expr = w.using_expr))
  union all
  select 'tenant_id_not_uuid', name, format_type(tenant_type, null) from tenant_table where tenant_type <> 'pg_catalog.uuid'::regtype
  union all
  select 'primary_key_without_tenant', t.name, coalesce((select array_to_string(cols, ',') from key_col k where k.conrelid = t.oid and k.contype = 'p'), 'no primary key')
  from tenant_table t
  where not exists (select 1 from key_col k where k.conrelid = t.oid and k.contype = 'p' and 'tenant_id' = any (k.cols))
  union all
  select 'unique_without_tenant', conrelid::regclass::text || '.' || conname, array_to_string(cols, ',')
  from key_col where contype = 'u' and not ('tenant_id' = any (cols))
  union all
  select 'exclusion_without_tenant', conrelid::regclass::text || '.' || conname,
         (select string_agg(format('%s with %s', c, o), ', ') from unnest(cols, ops) x(c, o))
  from key_col
  where contype = 'x' and not exists (select 1 from unnest(cols, ops) x(c, o) where x.c = 'tenant_id' and x.o = '=')
  union all
  select 'unique_index_without_tenant', indrelid::regclass::text || '.' || name, array_to_string(cols, ',')
  from unique_index where not ('tenant_id' = any (cols))
  union all
  select 'foreign_key_without_tenant', conrelid::regclass::text || '.' || conname,
         format('(%s) -> %s(%s)', array_to_string(cols, ','), confrelid::regclass, array_to_string(ref_cols, ','))
  from key_col
  where contype = 'f' and confrelid in (select oid from tenant_table)
    and not exists (select 1 from unnest(cols, ref_cols) x(c, r) where x.c = 'tenant_id' and x.r = 'tenant_id')
  union all
  select 'global_table_references_tenant_table', con.conrelid::regclass::text || '.' || con.conname,
         format('-> %s', con.confrelid::regclass)
  from pg_constraint con
  where con.contype = 'f' and con.confrelid in (select oid from tenant_table)
    and con.conrelid not in (select oid from tenant_table)
  union all
  select 'global_table_inherited_by_tenant_table', a.oid::regclass::text, string_agg(distinct a.tenant_oid::regclass::text, ',')
  from ancestor a
  where not exists (select 1 from pg_attribute x where x.attrelid = a.oid and x.attname = 'tenant_id' and not x.attisdropped)
  group by a.oid
  union all
  select 'view_without_security_invoker', v.oid::regclass::text, coalesce(array_to_string(v.reloptions, ','), 'no options')
  from pg_class v
  where v.oid in (select view_oid from over_tenant) and v.relkind = 'v'
    and coalesce((select lower(option_value) in ('true', 'on', 'yes', '1', 't', 'y') from pg_options_to_table(v.reloptions) where option_name = 'security_invoker'), false) = false
  union all
  select 'materialized_view_over_tenant_table', v.oid::regclass::text, null
  from pg_class v where v.oid in (select view_oid from over_tenant) and v.relkind = 'm'
  union all
  select 'login_is_superuser', rolname, null from login where rolsuper
  union all
  select 'login_bypasses_rls', rolname, null from login where rolbypassrls
  union all
  select 'login_can_become_privileged_role', r.rolname, null
  from pg_roles r
  where (r.rolsuper or r.rolbypassrls)
    and r.oid not in (select oid from login)
    and exists (select 1 from login l where pg_has_role(l.oid, r.oid, 'MEMBER'))
  union all
  select 'login_owns_or_is_member_of_owner', t.name, pg_get_userbyid(t.relowner)
  from tenant_table t where exists (select 1 from login l where pg_has_role(l.oid, t.relowner, 'MEMBER'))
  union all
  -- Row-level security does not apply to TRUNCATE. pg_has_role MEMBER also counts roles the login can only SET ROLE to.
  select 'login_can_truncate_tenant_table', t.name, string_agg(r.rolname, ',' order by r.rolname)
  from tenant_table t
  join pg_roles r on has_table_privilege(r.oid, t.oid, 'TRUNCATE')
  where exists (select 1 from login l where pg_has_role(l.oid, r.oid, 'MEMBER'))
  group by t.name
  union all
  select 'login_has_app_setting_default', coalesce(d.datname, 'all databases') || ' / ' || coalesce(pg_get_userbyid(nullif(s.setrole, 0)), 'all roles'),
         array_to_string(s.setconfig, ',')
  from pg_db_role_setting s left join pg_database d on d.oid = s.setdatabase
  where (s.setrole = 0 or exists (select 1 from login l where pg_has_role(l.oid, s.setrole, 'MEMBER')))
    and (s.setdatabase = 0 or d.datname = current_database())
    and exists (select 1 from unnest(s.setconfig) c where c ilike 'app.%')
  union all
  select 'session_has_app_setting', setting, current_setting(setting, true)
  from unnest(array['app.tenant_id', 'app.user_id', 'app.roles']) setting
  where coalesce(current_setting(setting, true), '') <> ''
)
select check_name, object, detail from problem order by check_name, object
`;

export interface WallCheckOptions {
  /**
   * The schemas whose tables are checked. Leave it out to check every
   * non-system schema, which is the safe default when a service has a
   * database of its own.
   */
  schemas?: readonly string[];
}

/**
 * Lists every gap in the tenant wall that the catalog shows, for the tables
 * and for the login `sql` is connected as. Run it outside any transaction, as
 * the login the service serves with: the login checks are about that login.
 * An empty list means no gap was found.
 */
export async function findWallGaps(sql: Sql, options: WallCheckOptions = {}): Promise<WallGap[]> {
  const schemas = options.schemas ? [...options.schemas] : null;
  if (schemas && schemas.length === 0) throw new Error('schemas must name at least one schema; leave it out to check them all');
  const rows = await sql.begin('read only', async (tx) => {
    // Before anything else, since the checks below assume what 15 has.
    const [server] = await tx<{ num: number; version: string }[]>`
      select current_setting('server_version_num')::int as num, current_setting('server_version') as version`;
    if (!server || server.num < MIN_SERVER_VERSION_NUM) {
      return [{ check_name: 'server_version_unsupported', object: server?.version ?? 'unknown', detail: null }];
    }
    if (schemas) {
      const missing = await tx<{ name: string }[]>`
        select name from unnest(${schemas}::text[]) name where not exists (select 1 from pg_namespace where nspname = name)`;
      if (missing.length > 0) throw new Error(`No such schema to check: ${missing.map((m) => m.name).join(', ')}`);
    }
    return tx.unsafe<{ check_name: string; object: string; detail: string | null }[]>(WALL_GAPS_SQL, [schemas as never]);
  });
  return rows.map((row) => {
    const check = row.check_name as WallCheck;
    const kind = LOGIN_CHECKS.has(check) ? 'login' : 'table';
    const detail = row.detail ?? null;
    const message = `${row.object}: ${CHECK_TEXT[check]}${detail ? ` (${detail})` : ''}`;
    return { check, kind, object: row.object, detail, message };
  });
}

/** Thrown by `assertTenantWall` when the wall has any gap. */
export class TenantWallError extends Error {
  override name = 'TenantWallError';
  readonly gaps: readonly WallGap[];
  constructor(gaps: readonly WallGap[]) {
    super(`The tenant wall has ${gaps.length} gap${gaps.length === 1 ? '' : 's'}:\n${gaps.map((g) => `- ${g.message}`).join('\n')}`);
    this.gaps = gaps;
  }
}

/** Throws a `TenantWallError` naming every gap, or resolves if there is none. */
export async function assertTenantWall(sql: Sql, options: WallCheckOptions = {}): Promise<void> {
  const gaps = await findWallGaps(sql, options);
  if (gaps.length > 0) throw new TenantWallError(gaps);
}
