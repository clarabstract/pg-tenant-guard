import type { Sql } from 'postgres';
import { checkedSharedTables, policyDifference, type CatalogPolicy, type CheckedSharedTable, type TenantWallOptions } from './shared-tables.ts';

/** Each way the tenant wall can be missing or switched off. */
export type WallCheck =
  | 'login_role_switched'
  | 'login_is_superuser'
  | 'login_bypasses_rls'
  | 'login_can_become_privileged_role'
  | 'login_owns_or_is_member_of_owner'
  | 'login_can_truncate_tenant_table'
  | 'login_can_truncate_shared_table'
  | 'login_can_write_undeclared_table'
  | 'login_can_write_all_tables'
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
  | 'shared_table_missing'
  | 'shared_table_has_tenant'
  | 'shared_table_not_ordinary'
  | 'shared_table_policies_differ'
  | 'foreign_key_acts_on_shared_change'
  | 'view_without_security_invoker'
  | 'materialized_view_over_tenant_table'
  | 'server_version_unsupported';

/** One gap in the tenant wall. */
export interface WallGap {
  readonly check: WallCheck;
  /** `login` for the checks about the login and its session, `table` for the rest. */
  readonly kind: 'login' | 'table';
  /** What it's about: a table, `<table>.<constraint or index>`, a view, a role, a schema, the database or a setting. */
  readonly object: string;
  /** More about what was found, for the checks that have more to say, else `null`. Written for people. */
  readonly detail: string | null;
  /** `<object>: <what is wrong>`, then ` (<detail>)` when there is a detail. */
  readonly message: string;
}

const CHECK_TEXT: Record<WallCheck, string> = {
  login_role_switched: 'the connection runs as another role than its login (current_user is not session_user)',
  login_is_superuser: 'the login is a superuser, which skips row-level security',
  login_bypasses_rls: 'the login has BYPASSRLS',
  login_can_become_privileged_role: 'the login is a member of this role, which is a superuser or has BYPASSRLS',
  login_owns_or_is_member_of_owner: 'the login owns this table, or is a member of the role that does',
  login_can_truncate_tenant_table:
    'the login, or a role it is a member of, may TRUNCATE this tenant table, which empties it for every tenant',
  login_can_truncate_shared_table:
    'the login, or a role it is a member of, may TRUNCATE this shared table, which empties it whatever its policies say',
  login_can_write_undeclared_table:
    'the login, or a role it is a member of, may write to this, which has no tenant and is not declared as a shared table',
  login_can_write_all_tables:
    'the login is a member of this built-in role, which may insert, update and delete in every table without a grant on any',
  login_can_create_temporary_tables:
    'the login, or a role it is a member of, may create temporary tables in this database, which have no policy and stay on a pooled connection',
  login_can_create_schema:
    'the login, or a role it is a member of, may create schemas in this database, and tables with no policy in them',
  login_can_create_in_schema: 'the login, or a role it is a member of, may create tables in this schema, which would have no policy',
  login_has_app_setting_default: 'an app.* setting has a default that applies to the login, which would stand in for a missing one',
  session_has_app_setting: 'the session already has a value for this setting outside any transaction, which would stand in for a missing one',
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
  global_table_references_tenant_table: 'a table that is not a tenant table has a foreign key to a tenant table',
  global_table_inherited_by_tenant_table:
    "a table with no tenant_id is an inheritance ancestor of a tenant table, so reading it returns every tenant's rows",
  shared_table_missing: 'there is no such table, in a schema the check covers, to be the shared table declared under this name',
  shared_table_has_tenant: 'a table declared as shared is a tenant table',
  shared_table_not_ordinary: 'a policy on this shared table does not hold for all its rows, because it is not an ordinary table standing alone',
  shared_table_policies_differ: 'the policies on this shared table are not exactly those its declaration asks for',
  foreign_key_acts_on_shared_change:
    'a foreign key to a shared table has an action on delete or on update other than NO ACTION, which Postgres runs past every policy',
  view_without_security_invoker: "a view over a tenant table or a shared table runs with its owner's rights (no security_invoker)",
  materialized_view_over_tenant_table: 'a materialized view built over a tenant table keeps tenant rows outside row-level security',
  server_version_unsupported: 'the guard needs PostgreSQL 15 or later, and this server is older; nothing else was checked',
};

const LOGIN_CHECKS: ReadonlySet<WallCheck> = new Set<WallCheck>([
  'login_role_switched',
  'login_is_superuser',
  'login_bypasses_rls',
  'login_can_become_privileged_role',
  'login_owns_or_is_member_of_owner',
  'login_can_truncate_tenant_table',
  'login_can_truncate_shared_table',
  'login_can_write_undeclared_table',
  'login_can_write_all_tables',
  'login_can_create_temporary_tables',
  'login_can_create_schema',
  'login_can_create_in_schema',
  'login_has_app_setting_default',
  'session_has_app_setting',
]);

/** The oldest server the guard runs on, as `server_version_num`: 15 (`security_invoker` views). */
const MIN_SERVER_VERSION_NUM = 150000;

/** The policy text Postgres prints for the one accepted wall, via `pg_get_expr`, when only `pg_catalog` is on the `search_path`. */
const WALL_EXPRESSION = "(tenant_id = (current_setting('app.tenant_id'::text))::uuid)";

// The check's first statement, with two settings that change how pg_get_expr and
// quote_ident print, which the policy comparisons rely on. Catalog tables and functions below are named
// with their schema; this covers what can't be (operators, casts, and the text
// pg_get_expr prints), so nothing an earlier client left on the connection, and
// no temporary object, changes what a name means.
const PIN_SEARCH_PATH_SQL = `select pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true),
  pg_catalog.set_config('standard_conforming_strings', 'on', true),
  pg_catalog.set_config('quote_all_identifiers', 'off', true)`;

const SERVER_SQL = `
  select pg_catalog.current_setting('server_version_num')::int as num,
         pg_catalog.current_setting('server_version') as version,
         session_user::text as login`;

/** A relation's name, schema-qualified, each part quoted only where Postgres would quote it. */
function qualifiedName(oid: string): string {
  return `(select pg_catalog.quote_ident(qn.nspname) || '.' || pg_catalog.quote_ident(qc.relname)
           from pg_catalog.pg_class qc join pg_catalog.pg_namespace qn on qn.oid = qc.relnamespace where qc.oid = ${oid})`;
}

/**
 * A lateral subquery giving `roles`: the login's roles that hold `privilege`
 * on an object, each because it was granted to the role or the role owns the
 * object, and `PUBLIC` when it was granted to everyone. Null when none does.
 * `aclKind` is the object type `acldefault` takes: `r`, `d` or `n`.
 */
function holders(acl: string, aclKind: string, owner: string, privilege: string): string {
  return `lateral (
    select pg_catalog.string_agg(distinct who, ',' order by who) as roles
    from (
      select lr.rolname::text as who from login_role lr where lr.oid = ${owner}
      union all
      select case when a.grantee = 0 then 'PUBLIC' else lr.rolname::text end
      from pg_catalog.aclexplode(coalesce(${acl}, pg_catalog.acldefault('${aclKind}', ${owner}))) a
      left join login_role lr on lr.oid = a.grantee
      where a.privilege_type = '${privilege}' and (a.grantee = 0 or lr.oid is not null)
    ) holder
  ) h`;
}

/** Whether the check covers the schema named `nspname`: any but the system, TOAST and temporary ones. */
function coveredSchema(nspname: string): string {
  return `(${nspname} not in ('pg_catalog', 'information_schema') and pg_catalog.left(${nspname}, 8) not in ('pg_toast', 'pg_temp_'))`;
}

/** Whether the view whose `reloptions` these are runs with its caller's rights. */
function securityInvoker(reloptions: string): string {
  return `coalesce((select pg_catalog.lower(option_value) in ('true', 'on', 'yes', '1', 't', 'y')
                  from pg_catalog.pg_options_to_table(${reloptions}) where option_name = 'security_invoker'), false)`;
}

/** Text no Postgres name can hold, and which can't be sent as JSON: a NUL, or half a surrogate pair. */
const IMPOSSIBLE_IN_NAME = /[\0\p{Surrogate}]/gu;

/** A declared table as the query takes it. An impossible name is sent in a form that can be shown, marked so that it matches nothing. */
function declaredRow({ schema, name }: CheckedSharedTable, place: number) {
  const [nsp, rel] = [schema, name].map((part) => part.replace(IMPOSSIBLE_IN_NAME, '\ufffd'));
  return { place, nsp, rel, possible: nsp === schema && rel === name };
}

/** The query's row for each shared table's policies, which `policyDifference` turns into a gap or nothing. */
const SHARED_POLICIES = 'shared_table_policies';

// $1 is the declared shared tables as JSON, each as `declaredRow` makes it.
//
// A tenant table is any ordinary, partitioned or foreign table with a
// tenant_id column outside the system, TOAST and temporary schemas, and every
// partition or inheritance child of one, whatever its schema.
const WALL_GAPS_SQL = `
with recursive
has_tenant (oid) as (
  select c.oid
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'f')
    and ${coveredSchema('n.nspname')}
    and exists (select 1 from pg_catalog.pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
  union
  select i.inhrelid from pg_catalog.pg_inherits i join has_tenant h on i.inhparent = h.oid
),
tenant_table as (
  select c.oid, ${qualifiedName('c.oid')} as name, c.relrowsecurity, c.relforcerowsecurity, c.relowner, c.relacl,
         (select a.atttypid from pg_catalog.pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped) as tenant_type
  from pg_catalog.pg_class c
  where c.oid in (select oid from has_tenant) and c.relkind in ('r', 'p', 'f')
),
declared as (
  select d.place, pg_catalog.quote_ident(d.nsp) || '.' || pg_catalog.quote_ident(d.rel) as name,
         (select c.oid from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
          where d.possible and n.nspname::text = d.nsp and c.relname::text = d.rel and c.relkind in ('r', 'p', 'f') and ${coveredSchema('n.nspname')}) as oid
  from pg_catalog.json_to_recordset($1::text::json) as d(place int, nsp text, rel text, possible boolean)
),
shared_table as (
  select d.place, d.name, c.oid, c.relkind, c.relispartition, c.relrowsecurity, c.relforcerowsecurity, c.relowner, c.relacl
  from declared d join pg_catalog.pg_class c on c.oid = d.oid
  where d.oid not in (select oid from tenant_table)
),
-- Every table whose rows a policy holds.
walled_table as (
  select oid, name, relrowsecurity, relforcerowsecurity, relowner from tenant_table
  union all
  select oid, name, relrowsecurity, relforcerowsecurity, relowner from shared_table
),
-- What the login may read but not write to: tables neither tenant nor shared, and
-- views that write with their owner's rights.
unwritable as (
  select c.oid, c.relowner, c.relacl
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  where ${coveredSchema('n.nspname')}
    and (c.relkind in ('r', 'p', 'f') and c.oid not in (select oid from walled_table)
         or c.relkind = 'v' and not ${securityInvoker('c.reloptions')})
),
wall as (
  select p.polrelid, pg_catalog.pg_get_expr(p.polqual, p.polrelid) as using_expr, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) as check_expr
  from pg_catalog.pg_policy p
  where not p.polpermissive and p.polcmd = '*' and p.polroles = '{0}'
),
key_col as (
  select con.oid, con.conname, con.contype, con.conrelid, con.confrelid,
         pg_catalog.array_agg(a.attname order by k.ord) as cols,
         pg_catalog.array_agg(fa.attname order by k.ord) filter (where con.contype = 'f') as ref_cols,
         pg_catalog.array_agg(op.oprname order by k.ord) filter (where con.contype = 'x') as ops
  from pg_catalog.pg_constraint con
  cross join lateral pg_catalog.unnest(con.conkey) with ordinality k(attnum, ord)
  join pg_catalog.pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum
  left join pg_catalog.pg_attribute fa on con.contype = 'f' and fa.attrelid = con.confrelid and fa.attnum = con.confkey[k.ord]
  left join pg_catalog.pg_operator op on con.contype = 'x' and op.oid = con.conexclop[k.ord]
  where con.contype in ('p', 'u', 'f', 'x') and con.conrelid in (select oid from tenant_table)
  group by con.oid, con.conname, con.contype, con.conrelid, con.confrelid
),
-- Key columns only: an INCLUDE column doesn't make the index unique per tenant.
unique_index as (
  select i.indexrelid, i.indrelid, ic.relname as name,
         array(select a.attname from pg_catalog.generate_series(0, i.indnkeyatts - 1) n
               join pg_catalog.pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[n]) as cols
  from pg_catalog.pg_index i
  join pg_catalog.pg_class ic on ic.oid = i.indexrelid
  where i.indisunique and i.indrelid in (select oid from tenant_table)
    -- An index a constraint of this table is built on is reported as that constraint. A foreign
    -- key elsewhere that points at the index also names it in conindid, and doesn't count.
    and not exists (select 1 from pg_catalog.pg_constraint con
                    where con.conindid = i.indexrelid and con.conrelid = i.indrelid and con.contype in ('p', 'u', 'x'))
),
view_dep (view_oid, base_oid) as (
  select distinct r.ev_class, d.refobjid
  from pg_catalog.pg_depend d
  join pg_catalog.pg_rewrite r on r.oid = d.objid
  where d.classid = 'pg_catalog.pg_rewrite'::regclass and d.refclassid = 'pg_catalog.pg_class'::regclass and r.ev_class <> d.refobjid
),
-- Views and materialized views that reach a tenant table, at any depth.
over_tenant (view_oid) as (
  select view_oid from view_dep where base_oid in (select oid from tenant_table)
  union
  select vd.view_oid from view_dep vd join over_tenant o on vd.base_oid = o.view_oid
),
-- The same for a tenant table or a shared one.
over_walled (view_oid) as (
  select view_oid from view_dep where base_oid in (select oid from walled_table)
  union
  select vd.view_oid from view_dep vd join over_walled o on vd.base_oid = o.view_oid
),
ancestor (oid, tenant_oid) as (
  select i.inhparent, i.inhrelid from pg_catalog.pg_inherits i where i.inhrelid in (select oid from tenant_table)
  union
  select i.inhparent, a.tenant_oid from pg_catalog.pg_inherits i join ancestor a on i.inhrelid = a.oid
),
login as (
  select r.oid, r.rolname, r.rolsuper, r.rolbypassrls from pg_catalog.pg_roles r where r.rolname = session_user
),
-- The login and every role it is a member of, directly or indirectly, whatever the INHERIT and SET options of the grants.
member_of (oid) as (
  select oid from login
  union
  select m.roleid from pg_catalog.pg_auth_members m join member_of o on m.member = o.oid
),
-- A database's owner is a member of pg_database_owner without a row in pg_auth_members.
login_role as (
  select r.oid, r.rolname, r.rolsuper, r.rolbypassrls
  from pg_catalog.pg_roles r
  where r.oid in (select oid from member_of)
     or (r.rolname = 'pg_database_owner'
         and exists (select 1 from pg_catalog.pg_database d
                     where d.datname = pg_catalog.current_database() and d.datdba in (select oid from member_of)))
),
fk_action (code, action) as (
  values ('r', 'restrict'), ('c', 'cascade'), ('n', 'set null'), ('d', 'set default')
),
problem (check_name, object, detail) as (
  select 'rls_not_enabled', name, null from walled_table where not relrowsecurity
  union all
  select 'rls_not_forced', name, null from walled_table where not relforcerowsecurity
  union all
  select 'no_restrictive_tenant_wall', t.name,
         coalesce((select pg_catalog.string_agg(pg_catalog.format('%s (%s, %s): using %s, with check %s', p.polname,
                                            case when p.polpermissive then 'permissive' else 'restrictive' end,
                                            case p.polcmd when '*' then 'all commands' when 'r' then 'select' when 'a' then 'insert'
                                                          when 'w' then 'update' when 'd' then 'delete' end,
                                            coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), 'none'),
                                            coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), 'none')), '; ' order by p.polname)
                   from pg_catalog.pg_policy p where p.polrelid = t.oid), 'no policies')
  from tenant_table t
  where not exists (
    select 1 from wall w where w.polrelid = t.oid
      and w.using_expr = '${WALL_EXPRESSION.replaceAll("'", "''")}'
      and (w.check_expr is null or w.check_expr = w.using_expr))
  union all
  select 'tenant_id_not_uuid', name, pg_catalog.format_type(tenant_type, null) from tenant_table where tenant_type <> 'pg_catalog.uuid'::regtype
  union all
  select 'primary_key_without_tenant', t.name,
         coalesce((select pg_catalog.array_to_string(cols, ',') from key_col k where k.conrelid = t.oid and k.contype = 'p'), 'no primary key')
  from tenant_table t
  where not exists (select 1 from key_col k where k.conrelid = t.oid and k.contype = 'p' and 'tenant_id' = any (k.cols))
  union all
  select 'unique_without_tenant', ${qualifiedName('conrelid')} || '.' || conname, null
  from key_col where contype = 'u' and not ('tenant_id' = any (cols))
  union all
  select 'exclusion_without_tenant', ${qualifiedName('conrelid')} || '.' || conname, null
  from key_col
  where contype = 'x' and not exists (select 1 from rows from (pg_catalog.unnest(cols), pg_catalog.unnest(ops)) x(c, o) where x.c = 'tenant_id' and x.o = '=')
  union all
  select 'unique_index_without_tenant', ${qualifiedName('indrelid')} || '.' || name, null
  from unique_index where not ('tenant_id' = any (cols))
  union all
  select 'foreign_key_without_tenant', ${qualifiedName('conrelid')} || '.' || conname, null
  from key_col
  where contype = 'f' and confrelid in (select oid from tenant_table)
    and not exists (select 1 from rows from (pg_catalog.unnest(cols), pg_catalog.unnest(ref_cols)) x(c, r) where x.c = 'tenant_id' and x.r = 'tenant_id')
  union all
  select 'global_table_references_tenant_table', ${qualifiedName('con.conrelid')} || '.' || con.conname, null
  from pg_catalog.pg_constraint con
  where con.contype = 'f' and con.confrelid in (select oid from tenant_table)
    and con.conrelid not in (select oid from tenant_table)
  union all
  select 'global_table_inherited_by_tenant_table', ${qualifiedName('a.oid')},
         (select pg_catalog.string_agg(t.name, ',' order by t.name) from tenant_table t
          where t.oid in (select x.tenant_oid from ancestor x where x.oid = a.oid))
  from (select distinct oid from ancestor) a
  where not exists (select 1 from pg_catalog.pg_attribute x where x.attrelid = a.oid and x.attname = 'tenant_id' and not x.attisdropped)
  union all
  select 'view_without_security_invoker', ${qualifiedName('v.oid')}, null
  from pg_catalog.pg_class v
  where v.oid in (select view_oid from over_walled) and v.relkind = 'v' and not ${securityInvoker('v.reloptions')}
  union all
  select 'materialized_view_over_tenant_table', ${qualifiedName('v.oid')}, null
  from pg_catalog.pg_class v where v.oid in (select view_oid from over_tenant) and v.relkind = 'm'
  union all
  select 'login_role_switched', session_user::text, current_user::text where current_user <> session_user
  union all
  select 'login_is_superuser', rolname, null from login where rolsuper
  union all
  select 'login_bypasses_rls', rolname, null from login where rolbypassrls
  union all
  select 'login_can_become_privileged_role', lr.rolname, null
  from login_role lr
  where (lr.rolsuper or lr.rolbypassrls) and lr.oid not in (select oid from login)
  union all
  select 'login_owns_or_is_member_of_owner', t.name, lr.rolname
  from walled_table t join login_role lr on lr.oid = t.relowner
  union all
  -- Row-level security does not apply to TRUNCATE.
  select 'login_can_truncate_tenant_table', t.name, h.roles
  from tenant_table t cross join ${holders('t.relacl', 'r', 't.relowner', 'TRUNCATE')}
  where h.roles is not null
  union all
  select 'login_can_truncate_shared_table', t.name, h.roles
  from shared_table t cross join ${holders('t.relacl', 'r', 't.relowner', 'TRUNCATE')}
  where h.roles is not null
  union all
  select 'login_can_write_undeclared_table', ${qualifiedName('g.oid')},
         pg_catalog.string_agg(g.privilege || ': ' || g.roles, '; ' order by g.privilege)
  from (
    select held.oid, held.privilege, pg_catalog.string_agg(distinct held.who, ',' order by held.who) as roles
    from (
      select u.oid, w.privilege, lr.rolname::text as who
      from unwritable u join login_role lr on lr.oid = u.relowner
      cross join pg_catalog.unnest(array['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) w(privilege)
      union all
      select u.oid, a.privilege_type, case when a.grantee = 0 then 'PUBLIC' else lr.rolname::text end
      from unwritable u
      cross join lateral (
        select x.grantee, x.privilege_type from pg_catalog.aclexplode(u.relacl) x
        union all
        select x.grantee, x.privilege_type
        from pg_catalog.pg_attribute c cross join lateral pg_catalog.aclexplode(c.attacl) x
        where c.attrelid = u.oid and not c.attisdropped
      ) a
      left join login_role lr on lr.oid = a.grantee
      where a.privilege_type in ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE') and (a.grantee = 0 or lr.oid is not null)
    ) held
    group by held.oid, held.privilege
  ) g
  group by g.oid
  union all
  select 'login_can_write_all_tables', rolname, null from login_role where rolname = 'pg_write_all_data'
  union all
  select 'shared_table_missing', name, null from declared where oid is null
  union all
  select 'shared_table_has_tenant', name, null from declared where oid in (select oid from tenant_table)
  union all
  select 'shared_table_not_ordinary', t.name, k.kinds
  from shared_table t
  cross join lateral (
    select pg_catalog.string_agg(kind, ', ' order by place) as kinds
    from (values
      (1, 'partitioned', t.relkind = 'p'),
      (2, 'a partition', t.relispartition),
      (3, 'a foreign table', t.relkind = 'f'),
      (4, 'an inheritance parent', t.relkind <> 'p' and exists (select 1 from pg_catalog.pg_inherits i where i.inhparent = t.oid)),
      (5, 'an inheritance child', not t.relispartition and exists (select 1 from pg_catalog.pg_inherits i where i.inhrelid = t.oid))
    ) v(place, kind, holds)
    where holds
  ) k
  where k.kinds is not null
  union all
  select 'foreign_key_acts_on_shared_change', ${qualifiedName('con.conrelid')} || '.' || con.conname,
         pg_catalog.concat_ws(', ', 'on delete ' || d.action, 'on update ' || u.action)
  from pg_catalog.pg_constraint con
  left join fk_action d on d.code = con.confdeltype
  left join fk_action u on u.code = con.confupdtype
  where con.contype = 'f' and con.confrelid in (select oid from shared_table) and (con.confdeltype <> 'a' or con.confupdtype <> 'a')
  union all
  select '${SHARED_POLICIES}', t.name,
         pg_catalog.json_build_object('place', t.place, 'policies', coalesce(
           (select pg_catalog.json_agg(pg_catalog.json_build_object(
                     'name', p.polname,
                     'permissive', p.polpermissive,
                     'command', case p.polcmd when '*' then 'all' when 'r' then 'select' when 'a' then 'insert' when 'w' then 'update' when 'd' then 'delete' end,
                     'everyone', p.polroles = '{0}',
                     'owner', p.polroles = array[t.relowner],
                     'to', array(select case when pr.oid = 0 then 'PUBLIC' else pg_catalog.pg_get_userbyid(pr.oid)::text end
                                 from pg_catalog.unnest(p.polroles) pr(oid) order by 1),
                     'using', pg_catalog.pg_get_expr(p.polqual, p.polrelid),
                     'check', pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid)) order by p.polname)
            from pg_catalog.pg_policy p where p.polrelid = t.oid), '[]'::json))::text
  from shared_table t
  union all
  select 'login_can_create_temporary_tables', d.datname, h.roles
  from pg_catalog.pg_database d cross join ${holders('d.datacl', 'd', 'd.datdba', 'TEMPORARY')}
  where d.datname = pg_catalog.current_database() and h.roles is not null
  union all
  select 'login_can_create_schema', d.datname, h.roles
  from pg_catalog.pg_database d cross join ${holders('d.datacl', 'd', 'd.datdba', 'CREATE')}
  where d.datname = pg_catalog.current_database() and h.roles is not null
  union all
  select 'login_can_create_in_schema', pg_catalog.quote_ident(n.nspname), h.roles
  from pg_catalog.pg_namespace n cross join ${holders('n.nspacl', 'n', 'n.nspowner', 'CREATE')}
  where h.roles is not null
  union all
  select 'login_has_app_setting_default',
         coalesce(d.datname::text, 'all databases') || ' / ' || coalesce(r.rolname::text, 'all roles'), null
  from pg_catalog.pg_db_role_setting s
  left join pg_catalog.pg_database d on d.oid = s.setdatabase
  left join pg_catalog.pg_roles r on r.oid = s.setrole
  where (s.setrole = 0 or s.setrole in (select oid from login_role))
    and (s.setdatabase = 0 or d.datname = pg_catalog.current_database())
    and exists (select 1 from pg_catalog.unnest(s.setconfig) c where c ilike 'app.%')
  union all
  select 'session_has_app_setting', setting, null
  from pg_catalog.unnest(array['app.tenant_id', 'app.user_id', 'app.roles']) setting
  where coalesce(pg_catalog.current_setting(setting, true), '') <> ''
)
select check_name::text as check_name, object::text as object, detail::text as detail from problem
`;

interface Found {
  login: string;
  rows: { check_name: string; object: string; detail: string | null }[];
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Rejected by `assertTenantWall` when the wall has a gap. */
export class TenantWallError extends Error {
  override readonly name = 'TenantWallError' as const;
  /** The `session_user` the check ran as. */
  readonly login: string;
  /** Every gap found, sorted by `check` and then by `object`. */
  readonly gaps: readonly WallGap[];
  constructor(login: string, gaps: readonly WallGap[]) {
    super(
      `The tenant wall has ${gaps.length} gap${gaps.length === 1 ? '' : 's'}, checked as login ${login}:\n${gaps.map((g) => `- ${g.message}`).join('\n')}`,
    );
    this.login = login;
    this.gaps = gaps;
  }
}

/**
 * Checks, from the catalog, that every tenant table is walled off by tenant,
 * that each table in `options.sharedTables` can be written only by the roles
 * or triggers given for it, that the login can write to no other table, and
 * that it can't see past the wall or make a table, a temporary one included. Resolves when
 * there is no gap; rejects with `TenantWallError` naming every gap found.
 *
 * It runs every check in one read-only transaction on one connection of
 * `sql`, as that connection's `session_user`.
 */
export async function assertTenantWall(sql: Sql, options: TenantWallOptions = {}): Promise<void> {
  const shared = checkedSharedTables(options?.sharedTables);
  const declared = JSON.stringify(shared.map(declaredRow));
  const found = (await sql.begin('read only', async (tx): Promise<Found> => {
    await tx.unsafe(PIN_SEARCH_PATH_SQL);
    const [server] = await tx.unsafe<{ num: number; version: string; login: string }[]>(SERVER_SQL);
    if (!server) throw new Error('The server did not answer the version query');
    // Before anything else, since the checks below assume what 15 has.
    if (server.num < MIN_SERVER_VERSION_NUM) {
      return { login: server.login, rows: [{ check_name: 'server_version_unsupported', object: server.version, detail: null }] };
    }
    const rows = await tx.unsafe<Found['rows']>(WALL_GAPS_SQL, [declared]);
    return { login: server.login, rows: [...rows] };
  })) as Found;
  const rows = found.rows.flatMap((row) => {
    if (row.check_name !== SHARED_POLICIES) return [row];
    const { place, policies } = JSON.parse(row.detail!) as { place: number; policies: CatalogPolicy[] };
    const detail = policyDifference(shared[place]!, policies);
    return detail === null ? [] : [{ check_name: 'shared_table_policies_differ', object: row.object, detail }];
  });
  if (rows.length === 0) return;
  const gaps = rows
    .map((row): WallGap => {
      const check = row.check_name as WallCheck;
      const detail = row.detail ?? null;
      return {
        check,
        kind: LOGIN_CHECKS.has(check) ? 'login' : 'table',
        object: row.object,
        detail,
        message: `${row.object}: ${CHECK_TEXT[check]}${detail === null ? '' : ` (${detail})`}`,
      };
    })
    .sort((a, b) => compare(a.check, b.check) || compare(a.object, b.object));
  throw new TenantWallError(found.login, gaps);
}
