# pg-tenant-guard

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in one unattended session from a brief; no human has read the code. It has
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
A scope that isn't safe to set (a tenant that isn't a UUID, a role with a
comma) is refused before anything is sent.

`findWallGaps(sql, { schemas? })` returns the gaps instead of throwing. Run
either as the service's own login, outside a transaction.

## What the wall check looks for

Every ordinary or partitioned table with a `tenant_id` column must have:

- row-level security enabled and forced;
- a restrictive policy for all commands and all roles whose `USING` is
  exactly `tenant_id = current_setting('app.tenant_id')::uuid`, with no
  `WITH CHECK` or the same one (a looser check lets other tenants' rows in);
- `tenant_id` in its primary key and in every unique key, unique index and
  exclusion constraint, and mapped to `tenant_id` in every foreign key to
  another tenant table.

And:

- no view over a tenant table without `security_invoker`, at any depth, and
  no materialized view over one;
- no table without `tenant_id` that references a tenant table.

The login must not be a superuser, have `BYPASSRLS`, belong to a role that
is either, own a tenant table or belong to the role that does, or have an
`app.*` default from `ALTER ROLE`/`ALTER DATABASE`. Its session must not
already carry an `app.*` setting.

Not checked: security-definer functions that read tenant tables, and
policies equivalent to the wall but written differently (they're reported
as gaps, which errs safe).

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

The plan is `C:\agents\solutions\framework-runtime\spec\solution-spec.draft.yaml`,
component `pg-tenant-guard`.
