# pg-tenant-guard

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in unattended sessions from briefs; no human has read the code. It has
> unit tests and tests against a real PostgreSQL 18, but treat it as
> unaudited: this is the part whose failure lets one tenant read another's
> data. Details in [AI-DECLARATION.md](AI-DECLARATION.md).

Confines a Postgres transaction to one tenant, user and set of roles,
read-only on request, and checks at startup that every tenant table is
walled off by row-level security and that the login doesn't skip the wall.
It takes a [postgres.js](https://github.com/porsager/postgres) pool and
names nothing above it.

It guards against a service author's mistakes: a query that forgets the
tenant, a table without the policy, a login that owns its tables. Handler
code and the service's database are trusted; SQL written to get round the
wall is not something it tries to stop.

It needs PostgreSQL 15 or later (the wall check reports an older server as
`server_version_unsupported` and checks nothing else), and a direct or
session-pooled connection: see "Connection poolers" below.

## Usage

```ts
import postgres from 'postgres';
import { tenantTransaction, assertTenantWall } from 'pg-tenant-guard';

const sql = postgres(process.env.DATABASE_URL); // a login that owns no tables

await assertTenantWall(sql); // throws TenantWallError naming every gap

const rows = await tenantTransaction(
  sql,
  { tenantId, userId, roles: ['CHAT'], readOnly: true }, // UUIDs
  (tx) => tx`select id, title from item where id = ${id}`, // no tenant condition needed
);
```

`tenantTransaction` opens `BEGIN READ ONLY` or `BEGIN READ WRITE`, sets
`app.tenant_id`, `app.user_id` and `app.roles` (comma-separated) with
`set_config(..., true)`, so none of them outlives the transaction, and runs
the work. It commits when the work resolves and rolls back when it throws.

Before committing it reads the state back and refuses, rolling back, with
`TenantTransactionError` if:

- the three settings are not the ones it set;
- it is no longer the same transaction (the transaction's start time has
  changed: the work ran `COMMIT` or `ROLLBACK`);
- a temporary table exists, even one made `ON COMMIT DROP` (drop it before
  the work returns), or a `WITH HOLD` cursor is open. Both outlive the
  transaction, so the next caller on the connection could read this
  tenant's rows from them.

A transaction costs four round trips plus the work's own: `BEGIN`, the
settings query, the closing check and `COMMIT`. Both guard queries are
prepared. Temporary tables are counted only when the session has a
temporary schema. A scope that isn't safe to set (a tenant that isn't a
UUID, a role with a comma) is refused before anything is sent.

`findWallGaps(sql, { schemas? })` returns the gaps instead of throwing.
Run either as the service's own login, outside a transaction. An empty
`schemas` list or a schema that doesn't exist is refused with an error
rather than checking nothing.

## What the wall check looks for

Every ordinary or partitioned table with a `tenant_id` column in the
schemas checked, and every partition and inheritance child of one in any
schema, must have:

- row-level security enabled and forced;
- `tenant_id` of type `uuid`;
- a restrictive policy for all commands and all roles whose `USING` is
  exactly `tenant_id = current_setting('app.tenant_id')::uuid`, with no
  `WITH CHECK` or the same one (a looser check lets other tenants' rows in);
- `tenant_id` in its primary key and in every unique key and unique index
  as a key column (an `INCLUDE` column doesn't count), compared with `=` in
  every exclusion constraint, and mapped to `tenant_id` in every foreign key
  to another tenant table.

And:

- no view over a tenant table without `security_invoker`, at any depth,
  and no materialized view over a tenant table, at any depth;
- no table without `tenant_id` that references a tenant table;
- no table without `tenant_id` that a tenant table inherits from: reading
  the parent returns the children's rows under the parent's rules.

The login (`session_user` and `current_user`) must not be a superuser or
have `BYPASSRLS`, belong to a role that is or has, or own a tenant table or
belong to the role that does, and it must not hold `TRUNCATE` on a tenant
table, directly or through a role it can become (row-level security doesn't
apply to `TRUNCATE`, so a handler's truncate would empty every tenant's rows;
grant `SELECT, INSERT, UPDATE, DELETE`, not `ALL`). It must not have an `app.*` default from
`ALTER ROLE`/`ALTER DATABASE`, and its session must not already carry an
`app.*` setting.

Nothing beyond the tables, policies and grants is needed in the database.

## Connection poolers

Connect directly, through a pooler in session mode, or through a
transaction-mode pooler (PgBouncer's `pool_mode = transaction`, a Neon
`-pooler` endpoint) that supports protocol-level prepared statements, since
the guard prepares its queries. The tenant settings are transaction-local, and
the closing check for temporary tables and held cursors runs inside the
transaction, on the connection the pooler has pinned to it, so work that leaves
either behind is still refused and rolled back.

Tested: on 3 December 2026 the database tests were run with the service login
on a Neon `-pooler` endpoint (PgBouncer, transaction mode). The tenant,
temporary table, held cursor, session setting, tenant switch, prepared
statement and concurrent tenant tests passed. Not tested:

- other poolers, or any other Neon configuration;
- `findWallGaps` through a pooler. Run it on a direct connection, as the
  tests do.

Through a pooler, a backend may already have run a tenant's transaction, so a
query run outside `tenantTransaction` fails with `22P02` (invalid input for
uuid) instead of `42704` (the setting doesn't exist). It fails either way and
returns no rows.

The `findWallGaps` tests can't run on Neon, because they set `app.*` defaults
on roles, which Neon's admin role may not do.

## What this does not stop

- **Work that ends its own transaction.** Work that runs `COMMIT` keeps
  what it wrote, before and after; the guard reports it but can't undo it.
- **A tenant switch undone inside the transaction.** Work that sets
  `app.tenant_id` to something else, uses it, and sets it back is not seen:
  the guard compares only the start and the end.
- **Session state other than temporary tables and held cursors**, such as
  a `SET ROLE` or `SET search_path` the work makes and commits. Handlers
  are trusted not to. (A prepared statement carries no rows: policies run
  with the next transaction's settings.)
- **Data copied out of the wall** by a migration or a privileged job into
  a table without `tenant_id`, a file or another database.
- **Code the check can't read**, such as function bodies.
- **A `SECURITY DEFINER` function or a rule** owned by a role the wall
  doesn't hold: it runs with its owner's rights.
- **A foreign table** holding tenant rows.
- **Tenant tables in a schema the check wasn't told about** that the
  login's `search_path` reaches: list every schema handlers can reach.
  This includes an inheritance parent in such a schema: a login granted
  TRUNCATE on the parent can empty walled child tables.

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
