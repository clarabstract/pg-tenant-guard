# pg-tenant-guard

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in unattended sessions from briefs; no human has read the code. It has
> unit tests and tests against a real PostgreSQL 18, but treat it as
> unaudited: this is the part whose failure lets one tenant read another's
> data. Details in [AI-DECLARATION.md](AI-DECLARATION.md).

Confines a Postgres transaction to one tenant, user and set of roles,
read-only on request, and checks at startup that every tenant table is
walled off by row-level security, that a table every tenant shares can be
written only by the roles or triggers declared for it, and that the login can't see past
the wall, write to any other table or make one. It takes a [postgres.js](https://github.com/porsager/postgres)
pool and names nothing above it.

It guards against a service author's mistakes: a query that forgets the
tenant, a table without the policy, a login that owns its tables, something
an earlier client left on a pooled connection. Handler code and the
service's database are trusted; SQL written to get round the wall is not
something it tries to stop.

It needs PostgreSQL 15 or later (the wall check reports an older server as
`server_version_unsupported` and checks nothing else). It works on a direct
connection and through a pooler: see "Connection poolers" below.

## Usage

```ts
import postgres from 'postgres';
import { tenantTransaction, assertTenantWall } from 'pg-tenant-guard';

const sql = postgres(process.env.DATABASE_URL); // a login that owns no tables

await assertTenantWall(sql); // rejects with TenantWallError naming every gap

const rows = await tenantTransaction(
  sql,
  { tenantId, userId, roles: ['CHAT'], readOnly: true }, // UUIDs
  (tx) => tx`select id, title from item where id = ${id}`, // no tenant condition needed
);
```

## `tenantTransaction(sql, scope, work)`

Opens `BEGIN READ ONLY` or `BEGIN READ WRITE` and, in its first statement,
sets all of these with `set_config(..., true)`, so none outlives the
transaction:

- `app.tenant_id`, `app.user_id` (lower-case UUIDs) and `app.roles`
  (comma-separated, `''` for none), exported as `SETTINGS`;
- `search_path`: `scope.schemas` in order (default `['public']`), each quoted
  as an identifier, then `pg_temp`, so a temporary table is never found before
  a real one of the same name;
- `role = none`, so the work runs as the login itself, whatever `SET ROLE` an
  earlier client left on the connection.

It then runs the work, commits when it resolves and rolls back when it
rejects, with the work's own error.

Before committing it reads the state back and refuses, rolling back, with a
`TenantTransactionError` whose `reason` is the first of these that applies:

- `transaction_ended`: it is no longer the same transaction (the work ran
  `COMMIT` or `ROLLBACK`). What the work wrote before and after is not undone;
- `scope_changed`: one of the three settings is not the value set;
- `temporary_table_left`: a temporary table exists in the session, even one
  made `ON COMMIT DROP` (drop it before the work returns);
- `held_cursor_left`: a `WITH HOLD` cursor is open.

A temporary table or held cursor would outlive the transaction, so the next
caller given the connection could read this tenant's rows from it.

Work that calls postgres.js's own `tx.rollback()` is rolled back and refused
with `transaction_ended` too. One called after the work has resolved is refused
with the code `UNSAFE_TRANSACTION` and changes nothing. `tx.prepare()` throws:
a tenant transaction can't be prepared for a two-phase commit.

When the work resolves although a query in it failed, the transaction is
aborted: it is rolled back and the rejection is the `25P02` error Postgres
gives the closing check.

A scope that isn't safe to set is refused with `InvalidTenantScopeError`
before anything is sent: a tenant or user that isn't a UUID, a role that is
empty or has a comma, an empty `schemas` list, or a schema name that is empty
or starts with `pg_`.

A transaction costs four round trips plus the work's own: `BEGIN`, the
opening statement, the closing check and `COMMIT`. Both guard queries are
prepared. Temporary tables are counted only when the session has a
temporary schema.

## `assertTenantWall(sql, { sharedTables })`

Run it as the service's own login, at startup, before serving anything. It
resolves when it finds no gap and rejects with a `TenantWallError` otherwise:
`gaps` lists every gap (`check`, `kind`, `object`, `detail`, `message`), sorted
by `check` and then `object`, and `login` is the `session_user` it ran as.

It runs in one read-only transaction on one connection, with the
`search_path` pinned to `pg_catalog` for that transaction and every catalog
table and function named with its schema, so a `search_path` or a temporary
table left on the connection can't change what it reads. Tables, views and
schemas are named schema-qualified and quoted as Postgres would quote them.

It checks whatever database and login that connection reaches. Proving that
this is the database and login the service's transactions use is the
caller's job.

### Tables

A tenant table is every ordinary, partitioned or foreign table with a
`tenant_id` column in any schema but `pg_catalog`, `information_schema` and
the TOAST and temporary schemas, and every partition and inheritance child of
one. Each must have:

- row-level security enabled and forced (a foreign table can't, so one is
  always reported);
- `tenant_id` of type `uuid`;
- a restrictive policy for all commands and all roles whose `USING` is
  exactly `tenant_id = current_setting('app.tenant_id')::uuid`, with no
  `WITH CHECK` or the same one (a looser check lets other tenants' rows in);
- `tenant_id` in its primary key and in every unique key and unique index
  as a key column (an `INCLUDE` column doesn't count), compared with `=` in
  every exclusion constraint, and mapped to `tenant_id` in every foreign key
  to another tenant table.

And:

- no view over a tenant table or a shared table without
  `security_invoker`, at any depth, and no materialized view over a tenant table, at any depth;
- no table that isn't a tenant table with a foreign key to one;
- no table without `tenant_id` that a tenant table inherits from: reading
  the parent returns the children's rows under the parent's rules.

For example:

```sql
create policy tenant_wall on item as restrictive for all to public
  using (tenant_id = current_setting('app.tenant_id')::uuid);
```

beside the permissive policies that let rows through.

### Shared tables

A table with no `tenant_id` is read-only to the login unless it is declared:

```ts
await assertTenantWall(sql, {
  sharedTables: [{ name: 'genre', insert: ['EDITOR', 'ADMIN'], update: ['EDITOR', 'ADMIN'], delete: [] }],
});
```

`schema` defaults to `'public'`; names are exact and unquoted. `insert` may be
`'everyone'` instead of a list, or `'triggers'` ([below](#a-table-only-triggers-add-to)).
A declaration that isn't valid (an empty name
or role, a role with a comma or listed twice, a table given twice, a missing
list, or a role to update or delete beside `'triggers'`) is refused with `InvalidSharedTableError` before anything is sent.

A shared table needs row-level security enabled and forced, and exactly these
policies, under any names, permissive and to `PUBLIC`:

```sql
create policy anyone_reads on genre for select using (true);
create policy may_insert on genre for insert
  with check (string_to_array(current_setting('app.roles'), ',') && array['EDITOR', 'ADMIN']);
create policy may_update on genre for update
  using (string_to_array(current_setting('app.roles'), ',') && array['EDITOR', 'ADMIN']);
-- no delete policy, because `delete` is empty
```

The roles can be in any order, `'everyone'` is `with check (true)`, and the
update policy may repeat its `using` as its `with check`. The check compares
the text Postgres prints for the policy, so another way to write the same
condition is reported (`shared_table_policies_differ`).

It must also be an ordinary table (not partitioned, a partition, foreign, or
an inheritance parent or child: `shared_table_not_ordinary`), and every foreign key to it must be
`NO ACTION` on delete and update, since Postgres runs the others past every
policy (`foreign_key_acts_on_shared_change`). A declared table that doesn't
exist (`shared_table_missing`) or has a `tenant_id` (`shared_table_has_tenant`)
is a gap too.

Without the role an insert fails with `42501`, but an `UPDATE` or `DELETE`
changes no row and raises nothing, so check the roles before running the work.
An `INSERT ... ON CONFLICT DO UPDATE` or a `MERGE` that meets a row the caller
may not change fails with `42501`.
The table's owner is held too: a migration that fills the table sets
`app.roles` first, or, for a command whose list is empty and for an insert into
a table only triggers add to, turns `FORCE` off and on again in the same
transaction.

#### A table only triggers add to

A history of shared rows, for example, is written by triggers, with the rights
of the login whose statement fired them. So the login has to hold `INSERT` on
the table, but must not add a row itself. Declare it with `'triggers'`:

```ts
{ schema: 'history', name: 'genre_change', insert: 'triggers', update: [], delete: [] }
```

Its policies are then exactly these. The last is optional: it lets the owner
remove rows while row-level security is forced.

```sql
create policy anyone_reads on history.genre_change for select using (true);
create policy triggers_add on history.genre_change for insert
  with check (pg_trigger_depth() > 0);
create policy owner_removes on history.genre_change for delete
  to <the table's owner> using (true);
```

Which triggers add to it, and whether they add what they should, isn't
checked. Nor is whether the login could make a trigger of its own, which takes
the `TRIGGER` right on a table and a trigger function it may run.

### The login

The login is `session_user`. Its roles are itself and every role it is a
member of, directly or indirectly, whether or not it inherits that role's
rights. A role holds a privilege when it was granted to the role or to
`PUBLIC`, or the role owns the object. The check reports:

- `login_role_switched`: `current_user` is not `session_user`;
- `login_is_superuser`, `login_bypasses_rls`, and
  `login_can_become_privileged_role` for another of its roles that is a
  superuser or has `BYPASSRLS`;
- `login_owns_or_is_member_of_owner`: one of its roles owns a tenant table or a
  shared table;
- `login_can_truncate_tenant_table`: row-level security doesn't apply to
  `TRUNCATE`, so grant `SELECT, INSERT, UPDATE, DELETE`, not `ALL`;
- `login_can_truncate_shared_table`: the same for a shared table;
- `login_can_write_undeclared_table`: `INSERT`, `UPDATE`, `DELETE` or
  `TRUNCATE` on a table that is neither a tenant table nor declared shared, or
  on a column of one, or on a view without `security_invoker`;
- `login_can_write_all_tables`: one of its roles is `pg_write_all_data`, which
  may write to every table without a grant on any;
- `login_can_create_temporary_tables`: `TEMPORARY` on the database. `PUBLIC`
  has it by default, so it must be revoked:
  `revoke temporary on database <name> from public`;
- `login_can_create_schema`: `CREATE` on the database;
- `login_can_create_in_schema`: `CREATE` on any schema;
- `login_has_app_setting_default`: an `ALTER ROLE` or `ALTER DATABASE`
  default for an `app.*` setting applies to one of its roles here;
- `session_has_app_setting`: one of the three settings already has a value in
  the session.

Nothing beyond the tables, policies and grants is needed in the database.

## Connection poolers

Connect directly, through a pooler in session mode, or through a
transaction-mode pooler (PgBouncer's `pool_mode = transaction`, a Neon
`-pooler` endpoint) that supports protocol-level prepared statements, since
`tenantTransaction` prepares its two queries. Everything it sets is
transaction-local, and its first statement replaces whatever role,
`search_path` or `app.*` value another client left on the server connection.
The closing check runs inside the transaction, on the connection the pooler
has pinned to it, so work that leaves a temporary table or held cursor behind
is still refused and rolled back.

`assertTenantWall` sends its queries, none of them a named prepared
statement, in one transaction, so it stays on
one server connection through a transaction-mode pooler too.

Tested: on 3 December 2026 an earlier version's database tests were run with
the service login on a Neon `-pooler` endpoint (PgBouncer, transaction mode).
The tenant, temporary table, held cursor, session setting, tenant switch,
prepared statement and concurrent tenant tests passed. Not tested:

- this version through any pooler: the pinned `search_path`, the role reset
  and the wall check have only been run on direct connections;
- other poolers, or any other Neon configuration.

Through a pooler, a backend may already have run a tenant's transaction, so a
query run outside `tenantTransaction` fails with `22P02` (invalid input for
uuid) instead of `42704` (the setting doesn't exist). It fails either way and
returns no rows.

The wall check's login tests can't run on Neon, because they set `app.*`
defaults on roles, which Neon's admin role may not do.

## What this does not stop

- **Work that ends its own transaction.** Work that runs `COMMIT` keeps
  what it wrote, before and after; the guard reports it but can't undo it,
  and what it runs after is outside the read-only and tenant settings.
- **A tenant switch undone inside the transaction.** Work that sets
  `app.tenant_id` to something else, uses it, and sets it back is not seen:
  the guard compares only the start and the end.
- **Session state the work sets and commits**, other than temporary tables
  and held cursors, such as an advisory lock. A session-level `SET ROLE` or
  `SET search_path` doesn't reach the next tenant transaction, which sets
  its own. Handlers are trusted not to. (A prepared statement carries no
  rows: policies run with the next transaction's settings.)
- **Data copied out of the wall** by a migration or a privileged job into
  a table without `tenant_id`, a file or another database.
- **Function bodies, `SECURITY DEFINER` functions and rules.** They get
  round the forced policy only when a superuser or a `BYPASSRLS` role owns
  them and the author chose definer rights.
- **A wall check run against another database or login** than the one the
  service's transactions use. Matching the two is the caller's job.
- **Work that caught a failed query and recovered with its own `SAVEPOINT`
  SQL.** postgres.js still rolls the transaction back and rejects with the
  caught error; use `tx.savepoint()` instead.

## Tests

```
npm install
npm test        # build, type-check, unit and database tests
npm run test:unit
```

The database tests start one embedded PostgreSQL 18 cluster per run (data
in `.data`, `TEMP` in `.tmp`), give each test file its own database, and
stop the cluster with `pg_ctl stop -m fast`. They need Node 24 or later for
`--test-global-setup`; the package itself needs Node 22.15.

### Running the tests against an external database or a pooler

This is for checking how the guard behaves through a transaction-mode pooler
such as a Neon `-pooler` endpoint. It is not part of the normal run. Set both
variables, then run the database tests:

| Variable | What to set it to |
| --- | --- |
| `GUARD_TEST_ADMIN_URL` | A **direct** (not pooled) `postgres://` URL for a login that can `CREATE DATABASE` and `CREATE ROLE` (on Neon, the project's owner role). Used for setup, cleanup and everything the tests do as the owner or superuser. |
| `GUARD_TEST_APP_URL` | The **pooled** URL. Only its host, port and `sslmode` are used: the guarded service login is a role the tests create, and it connects to this endpoint. Its user and password are ignored. |

With neither set, the embedded cluster is used exactly as before. Setting
only one is an error. URLs and passwords are never printed.

```
GUARD_TEST_ADMIN_URL=postgres://... GUARD_TEST_APP_URL=postgres://...-pooler... npm test
```

Every database and login the run creates is named `gt<8 hex>_...`, with random
passwords for the owner and service logins, and is dropped at the end, also
when tests fail. The cleanup drops only names that carry that run's prefix.
If the process is killed mid-run, remove the leftovers named `gt<hex>_*` by hand.

What to expect:

- Only the service login goes through the pooled endpoint; the owner, the
  admin and the per-test logins connect directly.
- The admin login is not a real superuser on a hosted project. It is granted
  membership of the table-owner login so it can seed and truncate, and it needs
  `BYPASSRLS` for those writes to pass the forced policies. The test
  "finds a superuser login" is expected to fail there.
- Tests that rely on one physical connection staying with one client (the
  `max: 1` same-backend checks) or on connection startup parameters
  (`app.tenant_id` as a connection option) may fail through a transaction-mode
  pooler. Those failures are the information the run is for.
- The service login is given `TEMPORARY` on one test database, and the tests
  that leave a `SET ROLE`, a `search_path` or a temporary table on a
  connection before the next transaction assume the same backend.
