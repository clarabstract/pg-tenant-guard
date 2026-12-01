# pg-tenant-guard

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in one unattended session from a brief, then checked against the approved
> plan and attacked for gaps by two further Claude sessions; no human has
> read the code. It has
> unit tests and tests against a real PostgreSQL 18, but treat it as
> unaudited: this is the part whose failure lets one tenant read another's
> data. Details in [AI-DECLARATION.md](AI-DECLARATION.md).

Confines a Postgres transaction to one tenant, user and set of roles,
read-only on request, and checks at startup that every tenant table is
walled off by row-level security and that the login can't see past the
wall. It takes a [postgres.js](https://github.com/porsager/postgres) pool and
names nothing above it.

## Usage

```ts
import postgres from 'postgres';
import { tenantTransaction, assertTenantWall } from 'pg-tenant-guard';

const sql = postgres(process.env.DATABASE_URL); // a login that owns no tables

await assertTenantWall(sql); // throws TenantWallError naming every gap

const rows = await tenantTransaction(
  sql,
  { tenantId, userId, roles: ['CHAT'], readOnly: true }, // UUIDs
  (tx) => tx`select id, title from item`, // no tenant condition needed
);
```

`tenantTransaction` opens `BEGIN READ ONLY` or `BEGIN READ WRITE`, sets
`app.tenant_id`, `app.user_id` and `app.roles` (comma-separated) with
`set_config(..., true)`, so none of them outlives the transaction, then runs
the work. It commits when the work resolves and rolls back when it throws.
Before committing it reads the three settings and `current_user` back and
checks that the connection holds no temporary tables and no `WITH HOLD`
cursors; if a setting or the database role changed, the transaction ended
early, or a temporary table or held cursor exists, it rolls back (which also
undoes a session-wide `SET` or `SET ROLE` made in the work) and throws
`TenantTransactionError`. The temporary-table and cursor checks also run
before the work, so ones left on a pooled connection by code outside the
guard are refused too. Both outlive the transaction, so one tenant's rows in
them would reach the next transaction on that connection; `ON COMMIT DROP`
tables are refused as well. Left alone, because they carry no rows into the
next transaction: prepared statements (policies are bound when created, so
they run with the next tenant's setting), a session `search_path` (same
reason), `LISTEN` and session advisory locks.

A transaction costs four round trips plus the work's own: `BEGIN`, the
settings query, the closing check and `COMMIT`. The guard's own SQL is schema-qualified, so functions on
the login's `search_path` can't stand in for `set_config` or
`current_setting`.
A scope that isn't safe to set (a tenant that isn't a UUID, a role with a
comma) is refused before anything is sent.

`findWallGaps(sql, { schemas? })` returns the gaps instead of throwing. Run
either as the service's own login, outside a transaction. An empty `schemas`
list or a schema that doesn't exist is refused with an error rather than
checking nothing. The check reads policies with `pg_catalog` first on the
`search_path`, so a `current_setting` of the same name in another schema
shows up schema-qualified and isn't taken for the wall.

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

- no view over a tenant table without `security_invoker`, at any depth, and
  no materialized view over one;
- no table without `tenant_id` that references a tenant table;
- no table without `tenant_id` that a tenant table inherits from, at any
  depth: reading the parent returns the children's rows under the parent's
  rules, which are none;
- no foreign table with `tenant_id` (row-level security can't be enabled on
  one) and no user mapping at all: a mapping lets queries reach a database as
  another user, directly, through `dblink` or through definer-rights code,
  and the wall can't follow them there;
- no `SECURITY DEFINER` function (outside `pg_catalog`) owned by a role that
  is a superuser, has `BYPASSRLS`, or owns a tenant table or belongs to its
  owner, whether or not the login may execute it: a trigger fires it without
  an `EXECUTE` grant, and a table owner's rights can turn `FORCE` off;
- no rule on a table owned by a superuser or `BYPASSRLS` role whose actions
  read or write a tenant table, directly or through a view. A rule on a table
  owned by an ordinary role stays walled and is allowed.

The login (`session_user` and `current_user`) must not be a superuser, have
`BYPASSRLS`, belong to a role that is either, own a tenant table or belong
to the role that does, own the schema of a tenant table or belong to its
owner (it can drop and replace the table), belong to
`pg_execute_server_program` (it can read the data files), or have an `app.*`
default from `ALTER ROLE`/`ALTER DATABASE` (names matched
case-insensitively). Neither it nor any role it can `SET ROLE` to, inherited
or not, may hold `TRUNCATE` (it ignores row-level security), `TRIGGER` (a
trigger runs inside other tenants' transactions) or `REFERENCES` (foreign-key
checks ignore row-level security, so a key can test for another tenant's IDs)
on a tenant table, or `EXECUTE` on `pg_read_file`, `pg_read_binary_file` or
`lo_import` (they read the data files). Its session must not already carry
an `app.*` setting.

Not checked: `pg_read_server_files` and `pg_write_server_files` membership on
its own (without `EXECUTE` on the functions above, reading a data file
through `COPY` fails on its NUL bytes), `lo_export` and other ways of
writing server files (no way past the wall was shown); definer-rights code
owned by ordinary roles (it stays walled); and policies equivalent to the
wall but written differently (they're reported as gaps, which errs safe).

Not prevented: handler SQL that ends the transaction itself (`COMMIT`) and
then writes. In a read-only transaction that write lands; the guard reports
it with `TenantTransactionError` afterwards but can't undo it. Likewise
handler SQL that switches `app.tenant_id` and switches it back before the
work ends is not seen. Handlers are trusted not to issue transaction control
or set `app.*` settings.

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

## Design notes

In the ideas vault (`C:\agents\ideas`):

- `framework/how-it-works/tenancy-and-access.md`, section "Enforcing the wall"
- `framework/how-it-works/storage.md`, section "IDs"

The plan is `C:\agents\solutions\framework-runtime\spec\solution-spec.yaml`,
component `pg-tenant-guard`.
