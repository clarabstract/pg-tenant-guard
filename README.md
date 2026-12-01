# pg-tenant-guard

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in one unattended session from a brief, then checked against the approved
> plan and attacked for gaps by a second Claude session; no human has read
> the code. It has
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
Before committing it reads the three settings back and checks that the
connection holds no temporary tables; if a setting changed, the transaction
ended early or a temporary table exists, it rolls back and throws
`TenantTransactionError`. The same temporary-table check runs before the work,
so a table left on a pooled connection by code outside the guard is refused
too. Temporary tables outlive the transaction, so one tenant's rows in one
would reach the next transaction on that connection; `ON COMMIT DROP` tables
are refused as well. The guard's own SQL is schema-qualified, so functions on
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

Every ordinary or partitioned table with a `tenant_id` column must have:

- row-level security enabled and forced;
- a restrictive policy for all commands and all roles whose `USING` is
  exactly `tenant_id = current_setting('app.tenant_id')::uuid`, with no
  `WITH CHECK` or the same one (a looser check lets other tenants' rows in);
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
  rules, which are none.

The login (`session_user` and `current_user`) must not be a superuser, have
`BYPASSRLS`, belong to a role that is either, own a tenant table or belong
to the role that does, hold `TRUNCATE` on a tenant table (it ignores
row-level security), belong to `pg_execute_server_program` (it can read the
data files), or have an `app.*` default from `ALTER ROLE`/`ALTER DATABASE`
(names matched case-insensitively). Its session must not already carry an
`app.*` setting.

Not checked: security-definer functions that read tenant tables;
`pg_read_server_files` and `pg_write_server_files` (no way past the wall was
shown with them, unlike `pg_execute_server_program`); and policies
equivalent to the wall but written differently (they're reported as gaps,
which errs safe).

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
