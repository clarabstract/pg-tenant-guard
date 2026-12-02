import type { Sql, TransactionSql } from 'postgres';
import { serviceSchemas } from './tenant-transaction.ts';

/** One way the tenant wall could be seen past or switched off. */
export interface WallGap {
  /** What failed, such as `rls_not_forced` or `login_bypasses_rls`. */
  check: WallCheck;
  /**
   * `login` when it's about the login the check ran as or a role it can
   * become; `table` for anything else in the database (tables, views,
   * functions, rules, foreign servers, the server's version).
   */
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
    "no restrictive policy for all commands and all roles compares tenant_id with current_setting('app.tenant_id')::uuid, using only built-in functions and operators, for both reads and writes",
  primary_key_without_tenant: 'the primary key does not include tenant_id',
  unique_without_tenant: 'a unique constraint does not include tenant_id',
  unique_index_without_tenant: 'a unique index does not include tenant_id',
  exclusion_without_tenant: 'an exclusion constraint does not compare tenant_id with =',
  foreign_key_without_tenant: 'a foreign key to a tenant table does not map tenant_id to tenant_id',
  global_table_references_tenant_table: 'a table with no tenant_id references a tenant table',
  global_table_inherited_by_tenant_table:
    "a table with no tenant_id is an inheritance parent of a tenant table, so reading it returns every tenant's rows",
  view_without_security_invoker:
    "a view over a tenant table or a materialized view runs with its owner's rights (no security_invoker)",
  materialized_view_over_tenant_table:
    'a materialized view built over a tenant table, directly or through other views, keeps tenant rows outside row-level security',
  rule_over_tenant_table:
    'a rule runs with the rights of a role that skips row-level security or may read a materialized view, so its actions can reach any tenant',
  security_definer_function:
    'a SECURITY DEFINER function runs as a role that could see past or switch off the wall (a trigger fires it without any EXECUTE grant); the detail names what that role can do',
  foreign_table_with_tenant: 'a foreign table has tenant_id, and row-level security cannot be enabled on a foreign table',
  user_mapping_exists: 'a user mapping lets queries reach a database as another user, where the wall does not apply',
  login_is_superuser: 'the login is a superuser, which skips row-level security',
  login_bypasses_rls: 'the login has BYPASSRLS',
  login_can_become_privileged_role: 'the login belongs to a role that is a superuser or has BYPASSRLS',
  login_owns_or_is_member_of_owner: 'the login owns this tenant table, or belongs to the role that does',
  login_can_truncate_tenant_table: 'the login, or a role it can become, may TRUNCATE this tenant table, which empties it for every tenant',
  login_can_run_server_programs: 'the login belongs to pg_execute_server_program, so it can read the data files directly',
  login_can_read_server_files:
    'the login, or a role it can become, may EXECUTE a function that reads server files, so it can read the data files directly',
  login_can_trigger_tenant_table:
    "the login, or a role it can become, may create triggers on this tenant table, which run inside other tenants' transactions",
  login_can_reference_tenant_table:
    'the login, or a role it can become, may reference this tenant table in a foreign key, whose checks ignore row-level security',
  login_owns_schema_of_tenant_table:
    'the login owns the schema holding this tenant table, or belongs to the role that does, so it can drop and replace the table',
  login_can_create_in_schema:
    "the login, or a role it can become, may CREATE in this schema, so it can put a function, operator or type where other tenants' queries find it",
  login_can_create_schema:
    "the login, or a role it can become, may create schemas in this database, so it can put a function, operator or type where other tenants' queries find it",
  login_can_create_temp_objects:
    'the login, or a role it can become, may create temporary objects in this database, which outlive the transaction (TEMP is granted to PUBLIC by default: revoke it)',
  login_can_read_materialized_view:
    'the login, or a role it can become, may read this materialized view, whose rows row-level security does not wall off',
  login_can_read_all_stats:
    "the login belongs to pg_read_all_stats (pg_monitor includes it), so it can read every session's query text and more",
  login_has_app_setting_default: 'an app.* setting has a default that applies to the login, which would stand in for a missing one',
  session_has_app_setting: 'the session already has an app.* setting outside any transaction, which would stand in for a missing one',
  login_not_read_only_by_default:
    "a new session of the login in this database would not be read-only by default, so SQL it runs outside a transaction the guard opened can write (ALTER ROLE <login> SET default_transaction_read_only = on)",
  session_not_read_only_by_default:
    'this session is not read-only by default (a connection parameter or SET may have changed it), so SQL it runs outside a transaction the guard opened can write',
  login_search_path_unlisted:
    "the login's own search_path names a schema the service's searchPath leaves out; each transaction pins search_path to searchPath, so names there would not be found: pass searchPath",
  server_version_unsupported: 'the guard needs PostgreSQL 15 or later, and this server is older; nothing else was checked',
} as const;

const LOGIN_CHECKS = new Set<string>([
  'login_is_superuser',
  'login_bypasses_rls',
  'login_can_become_privileged_role',
  'login_owns_or_is_member_of_owner',
  'login_can_truncate_tenant_table',
  'login_can_run_server_programs',
  'login_can_read_server_files',
  'login_can_trigger_tenant_table',
  'login_can_reference_tenant_table',
  'login_owns_schema_of_tenant_table',
  'login_can_create_in_schema',
  'login_can_create_schema',
  'login_can_create_temp_objects',
  'login_can_read_materialized_view',
  'login_can_read_all_stats',
  'login_has_app_setting_default',
  'session_has_app_setting',
  'login_not_read_only_by_default',
  'session_not_read_only_by_default',
  'login_search_path_unlisted',
]);

/** The oldest server the guard runs on, as `server_version_num`: 15 (`pg_publication_namespace`, `security_invoker` views). */
export const MIN_SERVER_VERSION_NUM = 150000;

// What a setting of the login's would be in a new session in this database,
// from the catalog only, one row per candidate with its rank. Postgres
// applies, most specific first: the login in this database, the login, this
// database, then ALTER ROLE ALL. Only the login's own settings count (not
// those of roles it belongs to), as at login. A value from the server's
// configuration file is not counted: it can change without the service's
// database changing.
function loginDefaultSql(setting: string): string {
  return `
  select case when s.setdatabase <> 0 and s.setrole <> 0 then 1 when s.setrole <> 0 then 2 when s.setdatabase <> 0 then 3 else 4 end as rank,
         substr(c, strpos(c, '=') + 1) as value,
         case when s.setdatabase <> 0 and s.setrole <> 0 then 'set on the login in this database'
              when s.setrole <> 0 then 'set on the login'
              when s.setdatabase <> 0 then 'set on this database'
              else 'set on all roles' end as source
  from pg_db_role_setting s cross join lateral unnest(s.setconfig) c
  where (s.setrole = 0 or s.setrole = (select r.oid from pg_roles r where r.rolname = session_user))
    and (s.setdatabase = 0 or s.setdatabase = (select d.oid from pg_database d where d.datname = current_database()))
    and lower(split_part(c, '=', 1)) = '${setting}'`;
}

const LOGIN_SEARCH_PATH_SQL = `select value, source from (${loginDefaultSql('search_path')}) d order by rank limit 1`;

/** The policy text Postgres prints for the one accepted wall, via `pg_get_expr`. */
export const WALL_EXPRESSION = "(tenant_id = (current_setting('app.tenant_id'::text))::uuid)";

// A tenant table is any ordinary or partitioned table with a tenant_id column
// in the schemas checked, and every partition or inheritance child of one,
// whatever its schema. $1 is the list of schemas to check, or null for every
// non-system schema.
// Based on STARTUP_CHECK_SQL in runtime-spikes/local-postgres/lib/checks.js,
// with checks added for global tables, inheritance, exclusion constraints,
// INCLUDE columns, the wall's operator and column type, foreign tables and
// servers, definer-rights functions and rules, privileges that get round
// row-level security, and session settings.
const WALL_GAPS_SQL = `
with recursive
has_tenant (oid) as (
  select c.oid
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p', 'f')
    and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg\\_toast%'
    and ($1::text[] is null or n.nspname = any ($1::text[]))
    and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
  union
  select i.inhrelid from pg_inherits i join has_tenant h on i.inhparent = h.oid
),
tenant_table as (
  select c.oid, c.oid::regclass::text as name, c.relrowsecurity, c.relforcerowsecurity, c.relowner, c.relnamespace,
         (select a.atttypid from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped) as tenant_type
  from pg_class c
  where c.oid in (select oid from has_tenant) and c.relkind in ('r', 'p')
),
-- The printed text must match, and the policy may depend on nothing but its
-- own table: built-in functions, operators and types leave no pg_depend rows,
-- so a user-defined operator or function that prints the same is refused.
wall as (
  select p.polrelid, pg_get_expr(p.polqual, p.polrelid) as using_expr, pg_get_expr(p.polwithcheck, p.polrelid) as check_expr
  from pg_policy p
  where not p.polpermissive and p.polcmd = '*' and p.polroles = '{0}'
    and not exists (
      select 1 from pg_depend d
      where d.classid = 'pg_policy'::regclass and d.objid = p.oid
        and not (d.refclassid = 'pg_class'::regclass and d.refobjid = p.polrelid))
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
-- Views and materialized views over a tenant table, or over a materialized
-- view (whose rows row-level security never walls off), at any depth.
over_tenant (view_oid) as (
  select view_oid from view_dep
  where base_oid in (select oid from tenant_table) or base_oid in (select oid from pg_class where relkind = 'm')
  union
  select vd.view_oid from view_dep vd join over_tenant o on vd.base_oid = o.view_oid
),
-- Views and materialized views that reach a tenant table, at any depth: the
-- ones whose rows are tenant rows.
reaches_tenant (view_oid) as (
  select view_oid from view_dep where base_oid in (select oid from tenant_table)
  union
  select vd.view_oid from view_dep vd join reaches_tenant r on vd.base_oid = r.view_oid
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
-- Every role the login can act as: itself and every role it belongs to, with or without INHERIT.
reachable as (
  select r.oid, r.rolname from pg_roles r where exists (select 1 from login l where pg_has_role(l.oid, r.oid, 'MEMBER'))
),
-- Roles whose rights other code runs with: owners of SECURITY DEFINER
-- functions, and owners of tables that carry rules.
definer as (
  select p.proowner as oid from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where p.prosecdef and n.nspname not in ('pg_catalog', 'information_schema')
  union
  select c.relowner from pg_rewrite r join pg_class c on c.oid = r.ev_class
  where r.rulename <> '_RETURN' and c.relnamespace not in ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
),
-- Every role the login or one of those owners can act as, with or without INHERIT.
candidate as (
  select r.oid from pg_roles r
  where exists (select 1 from login l where pg_has_role(l.oid, r.oid, 'MEMBER'))
     or exists (select 1 from definer d where pg_has_role(d.oid, r.oid, 'MEMBER'))
),
-- The one list of what lets a role see past or switch off the wall when
-- code runs with its rights. Each privilege test counts what the role
-- inherits and what PUBLIC has; a role it can SET ROLE to is covered by
-- joining through pg_has_role(..., 'MEMBER').
power (oid, what, object) as (
  select oid, 'superuser', null::text from pg_roles where rolsuper and oid in (select oid from candidate)
  union all
  select oid, 'bypassrls', null from pg_roles where rolbypassrls and oid in (select oid from candidate)
  union all
  select t.relowner, 'owns_tenant_table', t.name from tenant_table t where t.relowner in (select oid from candidate)
  union all
  select n.nspowner, 'owns_schema_of_tenant_table', t.name
  from tenant_table t join pg_namespace n on n.oid = t.relnamespace where n.nspowner in (select oid from candidate)
  union all
  select c.oid, 'truncate', t.name from candidate c join tenant_table t on has_table_privilege(c.oid, t.oid, 'TRUNCATE')
  union all
  select c.oid, 'trigger', t.name from candidate c join tenant_table t on has_table_privilege(c.oid, t.oid, 'TRIGGER')
  union all
  -- has_any_column_privilege also sees REFERENCES granted on some columns only.
  select c.oid, 'references', t.name from candidate c join tenant_table t on has_any_column_privilege(c.oid, t.oid, 'REFERENCES')
  union all
  select c.oid, 'read_server_files', f.oid::regprocedure::text
  from candidate c join pg_proc f on has_function_privilege(c.oid, f.oid, 'EXECUTE')
  where f.pronamespace = 'pg_catalog'::regnamespace and f.proname in ('pg_read_file', 'pg_read_binary_file', 'lo_import')
  union all
  select oid, 'run_server_programs', null from candidate where oid = 'pg_execute_server_program'::regrole
  union all
  select oid, 'read_all_stats', null from candidate where oid = 'pg_read_all_stats'::regrole
  union all
  select c.oid, 'create_in_schema', n.nspname::text
  from candidate c join pg_namespace n on has_schema_privilege(c.oid, n.oid, 'CREATE')
  where n.nspname not like 'pg\\_temp\\_%' and n.nspname not like 'pg\\_toast\\_temp\\_%'
  union all
  select oid, 'create_schema', current_database()::text from candidate where has_database_privilege(oid, current_database(), 'CREATE')
  union all
  select oid, 'create_temp', current_database()::text from candidate where has_database_privilege(oid, current_database(), 'TEMP')
  union all
  select c.oid, 'read_materialized_view', m.oid::regclass::text
  from candidate c join pg_class m on m.relkind = 'm' and has_table_privilege(c.oid, m.oid, 'SELECT')
),
-- The default_transaction_read_only a new session of the login gets in this
-- database (see loginDefaultSql).
read_only_default (rank, value, source) as (${loginDefaultSql('default_transaction_read_only')}
),
effective_read_only (value, source) as (
  select value, source from read_only_default order by rank limit 1
),
-- Login gaps that name an object, with the roles the login can become that have it.
login_power (what, object, roles) as (
  select p.what, p.object, string_agg(distinct r.rolname, ',' order by r.rolname)
  from power p join reachable r on r.oid = p.oid
  group by p.what, p.object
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
  from pg_class v where v.oid in (select view_oid from reaches_tenant) and v.relkind = 'm'
  union all
  -- A rule's actions are checked against its table owner's rights for the
  -- relations they name (functions they call run as the caller), so what
  -- matters there is skipping row-level security or reading a materialized
  -- view. Any such rule is reported, whatever it names: a function or
  -- materialized view between it and a tenant table leaves no pg_depend row.
  select 'rule_over_tenant_table', r.ev_class::regclass::text || '.' || r.rulename,
         pg_get_userbyid(c.relowner) || ' (' || string_agg(distinct w.what, ', ' order by w.what) || ')'
  from pg_rewrite r join pg_class c on c.oid = r.ev_class
  join power w on pg_has_role(c.relowner, w.oid, 'MEMBER') and w.what in ('superuser', 'bypassrls', 'read_materialized_view')
  where r.rulename <> '_RETURN' and c.relnamespace not in ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
  group by r.ev_class, r.rulename, c.relowner
  union all
  -- Definer-rights code can do anything its owner can, so the owner is held
  -- to the same list as the login.
  select 'security_definer_function', p.oid::regprocedure::text,
         pg_get_userbyid(p.proowner) || ' (' || string_agg(distinct w.what, ', ' order by w.what) || ')'
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  join power w on pg_has_role(p.proowner, w.oid, 'MEMBER')
  where p.prosecdef and n.nspname not in ('pg_catalog', 'information_schema')
  group by p.oid, p.proowner
  union all
  select 'foreign_table_with_tenant', c.oid::regclass::text, null
  from pg_class c where c.oid in (select oid from has_tenant) and c.relkind = 'f'
  union all
  select 'user_mapping_exists', m.srvname || ' / ' || m.usename, null from pg_user_mappings m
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
  select case what
           when 'owns_tenant_table' then 'login_owns_or_is_member_of_owner'
           when 'owns_schema_of_tenant_table' then 'login_owns_schema_of_tenant_table'
           when 'truncate' then 'login_can_truncate_tenant_table'
           when 'trigger' then 'login_can_trigger_tenant_table'
           when 'references' then 'login_can_reference_tenant_table'
           when 'read_server_files' then 'login_can_read_server_files'
           when 'create_in_schema' then 'login_can_create_in_schema'
           when 'create_schema' then 'login_can_create_schema'
           when 'create_temp' then 'login_can_create_temp_objects'
           when 'read_materialized_view' then 'login_can_read_materialized_view'
         end,
         object, roles
  from login_power
  where what in ('owns_tenant_table', 'owns_schema_of_tenant_table', 'truncate', 'trigger', 'references', 'read_server_files',
                 'create_in_schema', 'create_schema', 'create_temp', 'read_materialized_view')
  union all
  select 'login_can_run_server_programs', l.rolname, null
  from login l where exists (select 1 from power p where p.what = 'run_server_programs' and pg_has_role(l.oid, p.oid, 'MEMBER'))
  union all
  select 'login_can_read_all_stats', l.rolname, null
  from login l where exists (select 1 from power p where p.what = 'read_all_stats' and pg_has_role(l.oid, p.oid, 'MEMBER'))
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
  union all
  -- Postgres' boolean spellings of true (any case, unique prefixes); anything else, or no setting, is a gap.
  select 'login_not_read_only_by_default', session_user::text,
         coalesce((select format('%s, %s', value, source) from effective_read_only), 'not set on the login or the database')
  where not coalesce((select lower(btrim(value)) in ('on', 't', 'tr', 'tru', 'true', 'y', 'ye', 'yes', '1') from effective_read_only), false)
  union all
  select 'session_not_read_only_by_default', session_user::text, current_setting('default_transaction_read_only')
  where current_setting('default_transaction_read_only') <> 'on'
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
  /**
   * The `searchPath` the service's transactions use (see
   * `TenantTransactionOptions`), default `['public']`. The login's own
   * `search_path` must name no schema outside it (besides `"$user"`,
   * `pg_catalog` and `pg_temp`), since the guard pins the path to it.
   */
  searchPath?: readonly string[];
}

/**
 * The schema names in a `search_path` value, read as Postgres reads one: a
 * comma-separated list, each name trimmed, a quoted name taken as written
 * (`""` for a quote), an unquoted one folded to lower case.
 */
export function parseSearchPath(text: string): string[] {
  const names: string[] = [];
  let i = 0;
  const space = (c: string | undefined) => c !== undefined && /\s/.test(c);
  while (i < text.length) {
    while (space(text[i])) i++;
    if (i >= text.length) break;
    let name = '';
    if (text[i] === '"') {
      i++;
      while (i < text.length) {
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            name += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        name += text[i++];
      }
    } else {
      while (i < text.length && text[i] !== ',' && !space(text[i])) name += text[i++];
      name = name.replace(/[A-Z]/g, (c) => c.toLowerCase());
    }
    while (space(text[i])) i++;
    if (text[i] === ',') i++;
    if (name !== '') names.push(name);
  }
  return names;
}

const PATH_NAMES_ALWAYS_ALLOWED = new Set(['$user', 'pg_catalog', 'pg_temp']);

/**
 * Lists every gap in the tenant wall that the catalog shows, for the tables
 * and for the login `sql` is connected as. Run it outside any transaction, as
 * the login the service serves with: the login checks are about that login.
 * An empty list means no gap was found.
 */
export async function findWallGaps(sql: Sql, options: WallCheckOptions = {}): Promise<WallGap[]> {
  const schemas = options.schemas ? [...options.schemas] : null;
  if (schemas && schemas.length === 0) throw new Error('schemas must name at least one schema; leave it out to check them all');
  const servicePath = serviceSchemas(options.searchPath);
  const rows = await sql.begin('read only', async (tx) => {
    // Before anything else, since the checks below assume what 15 has.
    const [server] = await tx<{ num: number; version: string }[]>`
      select pg_catalog.current_setting('server_version_num')::int as num, pg_catalog.current_setting('server_version') as version`;
    if (!server || server.num < MIN_SERVER_VERSION_NUM) {
      return [{ check_name: 'server_version_unsupported', object: server?.version ?? 'unknown', detail: null }];
    }
    // pg_catalog first, so a function, operator or type of the same name in
    // another schema is printed schema-qualified and can't pass for the wall,
    // and pg_temp named last, since otherwise it is searched before
    // pg_catalog and a temporary view named pg_class would answer for it.
    // The connection's own path stays in between only so that names print
    // as they would for the service. Qualified, since this runs before the
    // path is fixed.
    await tx`select pg_catalog.set_config('search_path', pg_catalog.concat_ws(', ', 'pg_catalog', nullif(pg_catalog.current_setting('search_path'), ''), 'pg_temp'), true)`;
    if (schemas) {
      const missing = await tx<{ name: string }[]>`
        select name from unnest(${schemas}::text[]) name where not exists (select 1 from pg_namespace where nspname = name)`;
      if (missing.length > 0) throw new Error(`No such schema to check: ${missing.map((m) => m.name).join(', ')}`);
    }
    const found = await tx.unsafe<{ check_name: string; object: string; detail: string | null }[]>(WALL_GAPS_SQL, [schemas as never]);
    return [...found, ...(await searchPathGaps(tx, servicePath))];
  });
  return rows.map((row) => {
    const check = row.check_name as WallCheck;
    const kind = LOGIN_CHECKS.has(check) ? 'login' : 'table';
    const detail = row.detail ?? null;
    const message = `${row.object}: ${CHECK_TEXT[check]}${detail ? ` (${detail})` : ''}`;
    return { check, kind, object: row.object, detail, message };
  });
}

/**
 * The login's own search_path, as a new session in this database would get
 * it from the catalog, against the service's: a schema it names that exists
 * here but isn't in the service's path would silently drop out when a
 * transaction pins the path.
 */
async function searchPathGaps(tx: TransactionSql, servicePath: readonly string[]) {
  const [configured] = await tx.unsafe<{ value: string; source: string }[]>(LOGIN_SEARCH_PATH_SQL);
  if (!configured) return [];
  const left = parseSearchPath(configured.value).filter((name) => !PATH_NAMES_ALWAYS_ALLOWED.has(name) && !servicePath.includes(name));
  if (left.length === 0) return [];
  const existing = await tx<{ name: string }[]>`select nspname::text as name from pg_namespace where nspname = any (${left}::text[])`;
  const missing = left.filter((name) => existing.some((e) => e.name === name));
  if (missing.length === 0) return [];
  const [login] = await tx<{ name: string }[]>`select session_user::text as name`;
  return [
    {
      check_name: 'login_search_path_unlisted',
      object: login!.name,
      detail: `${missing.join(', ')}; search_path ${configured.value}, ${configured.source}`,
    },
  ];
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
