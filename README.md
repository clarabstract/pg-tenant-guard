# pg-tenant-guard

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in one unattended session from a brief, then checked against the approved
> plan and attacked for gaps by three further Claude sessions, each of which
> found ways past the wall that the one before had missed; no human has
> read the code. It has
> unit tests and tests against a real PostgreSQL 18, but treat it as
> unaudited: this is the part whose failure lets one tenant read another's
> data. Details in [AI-DECLARATION.md](AI-DECLARATION.md).

Confines a Postgres transaction to one tenant, user and set of roles,
read-only on request, and checks at startup that every tenant table is
walled off by row-level security and that the login can't see past the
wall. It takes a [postgres.js](https://github.com/porsager/postgres) pool and
names nothing above it.

It needs PostgreSQL 15 or later (the wall check reports an older server as
a gap, `server_version_unsupported`, and checks nothing else), and a direct
or session-pooled connection: see "Connection poolers" below.

## Usage

```ts
import postgres from 'postgres';
import { tenantTransaction, assertTenantWall } from 'pg-tenant-guard';

const sql = postgres(process.env.DATABASE_URL); // a login that owns no tables

await assertTenantWall(sql, { searchPath: ['public'] }); // throws TenantWallError naming every gap

const rows = await tenantTransaction(
  sql,
  { tenantId, userId, roles: ['CHAT'], readOnly: true }, // UUIDs
  (tx) => tx`select id, title from item where id = ${id}`, // no tenant condition needed; bind every value
  { searchPath: ['public'] }, // optional; this is the default
);
```

The database needs two things beyond the tables, policies and grants, and
the wall check reports both when they're missing:

```sql
-- TEMP is granted to PUBLIC by default; grant it to no role the login can become.
REVOKE TEMPORARY ON DATABASE <db> FROM PUBLIC;
-- Nothing the login runs outside a transaction the guard opened can write.
ALTER ROLE <service_login> SET default_transaction_read_only = on;
```

The guard opens every transaction `READ WRITE` or `READ ONLY` explicitly, so
a mutation still writes. What the login runs anywhere else, including SQL a
handler sends after ending the guard's transaction with its own `COMMIT`,
runs read-only and its writes fail.

`tenantTransaction` opens `BEGIN READ ONLY` or `BEGIN READ WRITE`, sets
`app.tenant_id`, `app.user_id` and `app.roles` (comma-separated) with
`set_config(..., true)`, so none of them outlives the transaction, and pins
`search_path` the same way to `pg_catalog`, then the schemas in
`searchPath` (default `public`, quoted, so taken literally), then
`pg_temp`. Whatever `search_path` the connection has, the work's unqualified
names are looked up there and nowhere else, and a temporary type or table
can't stand in for a real one. `pg_catalog` comes first, where Postgres puts
it when a path leaves it out, so a function a migration put in the
service's schema with a built-in's name (`public.lower(text)`) doesn't
replace the built-in. Then it runs the work. It commits when the work
resolves and rolls back when it throws.

In the same query that sets the scope it checks the connection, and refuses
it if it carries a session-level `app.*` setting, runs as a role other than
its login (`SET ROLE`), or holds any temporary object (a table, type,
domain, function, operator: everything in the session's temporary schema)
or a `WITH HOLD` cursor. All of those outlive a transaction, so another
tenant's transaction could have left them, and none of them is supposed to
exist on a guard's connection.

Before committing it reads the state back and refuses if the three settings,
the role, the `search_path` or the read-only mode are not the ones it set,
if it is no longer the same transaction (the transaction's start time, to
the microsecond, which SQL can't set, has changed: the work ran `COMMIT` or
`ROLLBACK`), or if a temporary object or held cursor exists.

Both checks read only session state. Temporary objects are counted (in
every catalog with a namespace) only when the session has a temporary
schema, which a login without `TEMP` never gets; otherwise there are none to
count.
When the work throws, it checks the same where it still can: whether it is
still the same transaction, or, if the transaction had failed, what the
connection would carry over once rolled back.

On any refusal it throws `TenantTransactionError`, rolls back (which undoes
a session-wide `SET` or `SET ROLE` made in the work) and closes the
backend (`pg_terminate_backend` on itself, after `RESET ALL` and `RESET
ROLE`), so the connection is never handed to another transaction. A
connection whose opening check fails with an error is closed too.

Left alone, because they carry no rows into the next transaction: prepared
statements (policies are bound when created, so they run with the next
tenant's setting), `LISTEN`, session advisory locks, and a session
`search_path` (the transaction's own pinned one replaces it).

A transaction costs four round trips plus the work's own: `BEGIN`, the
settings query, the closing check and `COMMIT`; a failed one, one or two
more; one more each at the start and the end on a session that has a
temporary schema. The guard's queries are prepared where the pool allows it. The guard's own SQL is schema-qualified throughout and names no type,
so nothing on the connection's `search_path` can stand in for `set_config`,
`current_setting` or the catalogs. A scope or `searchPath` that isn't safe
to set (a tenant that isn't a UUID, a role with a comma, a schema named
`pg_temp`) is refused before anything is sent.

`findWallGaps(sql, { schemas?, searchPath? })` returns the gaps instead of
throwing. Run either as the service's own login, outside a transaction, with
the same `searchPath` the service's transactions use (default `['public']`). An empty `schemas`
list or a schema that doesn't exist is refused with an error rather than
checking nothing. The check runs with `pg_catalog` first on the
`search_path` and `pg_temp` named last (the connection's own path in
between, so names print as the service sees them): a `current_setting` of
the same name in another schema shows up schema-qualified and isn't taken
for the wall, and a temporary view named `pg_class` on the connection can't
answer for the catalog.

## What the wall check looks for

Every ordinary or partitioned table with a `tenant_id` column in the
schemas checked, and every partition and inheritance child of one in any
schema, must have:

- row-level security enabled and forced;
- `tenant_id` of type `uuid`;
- a restrictive policy for all commands and all roles whose `USING` is
  exactly `tenant_id = current_setting('app.tenant_id')::uuid`, with no
  `WITH CHECK` or the same one (a looser check lets other tenants' rows in),
  and which depends on nothing but its own table, so a user-defined operator
  or function that prints the same text is refused;
- `tenant_id` in its primary key and in every unique key and unique index
  as a key column (an `INCLUDE` column doesn't count), compared with `=` in
  every exclusion constraint, and mapped to `tenant_id` in every foreign key
  to another tenant table.

And:

- no view over a tenant table or over any materialized view without
  `security_invoker`, at any depth, and no materialized view over a tenant
  table, at any depth (one built only on global tables is not reported
  here, though the login still may not read it; see below);
- no table without `tenant_id` that references a tenant table;
- no table without `tenant_id` that a tenant table inherits from, at any
  depth: reading the parent returns the children's rows under the parent's
  rules, which are none;
- no foreign table with `tenant_id` (row-level security can't be enabled on
  one) and no user mapping at all: a mapping lets queries reach a database as
  another user, directly, through `dblink` or through definer-rights code,
  and the wall can't follow them there;
- no `SECURITY DEFINER` function (outside `pg_catalog`) whose owner, or any
  role the owner can `SET ROLE` to, holds anything on the list below that
  the login itself may not hold, whether or not the login may execute the
  function: a trigger fires it without an `EXECUTE` grant, and definer-rights
  code can do whatever its owner can (one owned by an ordinary role with
  `TRUNCATE` emptied a tenant table; one whose owner could run
  `pg_read_binary_file` read another tenant's rows from the data file);
- no rule (outside `pg_catalog`) on a table whose owner is a superuser, has
  `BYPASSRLS` or may read a materialized view, whatever the rule names: a
  rule's actions read and write relations with the owner's rights. Functions
  a rule calls run as the caller, so a rule on a table owned by an ordinary
  role stays walled and is allowed.

One list says what a role must not hold, for the login (`session_user` and
`current_user`) and every role it can `SET ROLE` to, inherited or not, and
for the owners of definer-rights code above. Each privilege test counts what
the role inherits and what `PUBLIC` has:

- superuser or `BYPASSRLS` (row-level security is skipped);
- ownership of a tenant table, or of the schema holding one (it can switch
  `FORCE` off, or drop and replace the table);
- `TRUNCATE` (ignores row-level security), `TRIGGER` (a trigger runs inside
  other tenants' transactions) or `REFERENCES` on a tenant table, including
  `REFERENCES` on only some of its columns (foreign-key checks ignore
  row-level security, so a key can test for another tenant's values);
- `EXECUTE` on `pg_read_file`, `pg_read_binary_file` or `lo_import`, or
  membership of `pg_execute_server_program` (they read the data files);
- membership of `pg_read_all_stats` (and so `pg_monitor`), which shows every
  session's query text;
- `CREATE` on any schema, or on the database (a function, operator or type
  of the login's own could be found by other tenants' queries);
- `TEMP` on the database (temporary objects outlive the transaction; see
  above about `PUBLIC`);
- `SELECT` on any materialized view (its rows aren't walled, and a
  materialized view built over a function leaves nothing in the catalog that
  ties it to a tenant table).

The login also must not have an `app.*` default from
`ALTER ROLE`/`ALTER DATABASE` (names matched case-insensitively), and its
session must not already carry an `app.*` setting.

And the login must be read-only by default. The check works out the
`default_transaction_read_only` a new session of the login in this database
would get, from the catalog, the way Postgres does at login: a setting on
the login in this database wins over one on the login, which wins over one
on the database, which wins over `ALTER ROLE ALL`. Only the login's own
settings count, not those of roles it belongs to, since Postgres applies
only those. The winning value must be one of Postgres' spellings of true
(`on`, `true`, `yes`, `1`, any case); no setting at all is a gap, even if
the server's configuration file says `on`, since that can change without the
database changing. The session the check runs on must also be read-only by
default, so a connection parameter that turns it off is reported too.

And the login's own `search_path`, as a new session in this database would
get it from the catalog (the same order as above), must name no schema that
exists here and isn't in `searchPath`, besides `"$user"`, `pg_catalog` and
`pg_temp` (`login_search_path_unlisted`): the guard pins the path to
`searchPath`, so names in such a schema would silently not be found. Pass
`searchPath` to the service. A path set only by a connection parameter or
in the server's configuration file is not checked.

## Connection poolers

Connect directly, or through a pooler in session mode. A transaction-mode
pooler (PgBouncer's `pool_mode = transaction`, a Neon `-pooler` endpoint) is
not supported: the guard reads and refuses session state (`SET ROLE`,
session settings, temporary objects, held cursors) that such a pooler moves
between clients, it prepares its queries, and when it refuses a connection
it closes that backend. It sends the closing statements (`ROLLBACK; RESET
ALL; RESET ROLE;` then `pg_terminate_backend` on itself) as one message so
they reach one backend, but behind a transaction-mode pooler that may not be
the backend the refused work ran on.

## What this does not stop

- **What a mutation wrote before ending its own transaction.** Work that
  runs `COMMIT` commits what it wrote so far; the guard sees that the
  transaction changed, throws `TenantTransactionError` and closes the
  connection, but can't undo that. Writes after the `COMMIT` fail, in a
  query or a mutation, because the login is read-only by default. Work that
  then opens its own `READ WRITE` transaction or turns the default off gets
  round that; handlers are trusted not to issue transaction control.
- **A tenant switch undone inside the same transaction.** Work that sets
  `app.tenant_id` (or the `search_path`) to something else, uses it, and sets
  it back before it returns, all within its own transaction, is not seen:
  the guard only compares the start and the end. Handlers are trusted not
  to set `app.*` settings or `search_path`.
- **Query text seen by other tenants.** Every tenant's transactions run as
  the same login, and Postgres shows a role every one of its own sessions'
  current query in `pg_stat_activity`, so a handler of one tenant can read
  another tenant's in-flight SQL text. Nothing at this level can hide it.
  Bind every value as a parameter (postgres.js does for
  `` tx`...${value}` ``) and never inline one into SQL text; bound values
  aren't shown there.
- **Data copied out of the wall.** Rows a migration or a privileged job copies
  from a tenant table into a table without `tenant_id`, a large object or a
  file are not walled, and only the forms listed above are detected.
- **Code the check can't read.** It doesn't look inside function bodies.
  Definer-rights code is judged by its owner's rights alone, and
  invoker-rights code by the caller's, which the checks above hold down.
- **A connection that can't be closed.** If `pg_terminate_backend` on the
  backend itself fails (it shouldn't for the login's own backend), the
  connection goes back to the pool; the next transaction's opening check
  still refuses it if it carries a role, `app.*` setting, temporary object or
  held cursor.

Not checked: `pg_read_server_files` and `pg_write_server_files` membership on
its own (without `EXECUTE` on the functions above, reading a data file
through `COPY` fails on its NUL bytes), `lo_export` and other ways of
writing server files (no way past the wall was shown); and policies
equivalent to the wall but written differently (they're reported as gaps,
which errs safe).

## Tests

```
npm install
npm test        # build, type-check, unit and database tests
npm run test:unit
```

The database tests start one embedded PostgreSQL 18 cluster per run (data
in `.data`, `TEMP` in `.tmp`), give each test file its own database (with
`TEMP` revoked from `PUBLIC`, as a service's must be; the service login is
read-only by default, as it must be too), and
stop the cluster with `pg_ctl stop -m fast`. They need Node 24 or later for
`--test-global-setup`; the package itself needs Node 22.15.

## Design notes

In the ideas vault (`C:\agents\ideas`):

- `framework/how-it-works/tenancy-and-access.md`, section "Enforcing the wall"
- `framework/how-it-works/storage.md`, section "IDs"

The plan is `C:\agents\solutions\framework-runtime\spec\solution-spec.yaml`,
component `pg-tenant-guard`.
