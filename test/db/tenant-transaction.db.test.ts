import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from 'postgres';
import { tenantTransaction, TenantTransactionError } from '../../src/index.ts';
import { createTestDatabase, clusterSql, ROLES, type TestDatabase } from '../support/cluster.ts';
import { NOTE_TABLE, PRIVATE_NOTE_TABLE, TENANT_A, TENANT_B, USER_1, USER_2 } from '../support/fixtures.ts';

const A = { tenantId: TENANT_A, userId: USER_1, roles: ['MEMBER'] };
const B = { tenantId: TENANT_B, userId: USER_2, roles: ['MEMBER'] };

async function pgCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
}

describe('tenantTransaction against Postgres', () => {
  let db: TestDatabase;
  let sql: Sql;
  let superuser: Sql;

  before(async () => {
    db = await createTestDatabase('guard_tx');
    await db.migrate(NOTE_TABLE + PRIVATE_NOTE_TABLE + `GRANT INSERT ON colour TO ${ROLES.service};`);
    // The wall check reports TEMP as a gap; it's granted here to show the transaction's own defences hold without that check.
    await db.asSuperuser(`GRANT TEMPORARY ON DATABASE ${db.name} TO ${ROLES.service}`);
    sql = db.connect(ROLES.service);
    superuser = db.connect(ROLES.superuser);
  });
  after(async () => {
    await db.drop();
  });

  async function reset() {
    await superuser`truncate note, note_tag, private_note`;
    await superuser`insert into note (tenant_id, body) values (${TENANT_A}, 'a1'), (${TENANT_A}, 'a2'), (${TENANT_B}, 'b1')`;
  }

  it('shows each tenant only its own rows, with no tenant condition in the query', async () => {
    await reset();
    const a = await tenantTransaction(sql, A, (tx) => tx`select body from note order by body`);
    const b = await tenantTransaction(sql, B, (tx) => tx`select body from note order by body`);
    assert.deepEqual(a.map((r) => r.body), ['a1', 'a2']);
    assert.deepEqual(b.map((r) => r.body), ['b1']);
  });

  it("returns nothing for another tenant's rows even when the query names that tenant", async () => {
    await reset();
    const rows = await tenantTransaction(sql, A, (tx) => tx`select body from note where tenant_id = ${TENANT_B}`);
    assert.equal(rows.length, 0);
  });

  it('confines updates and deletes with no tenant condition to the tenant', async () => {
    await reset();
    const updated = await tenantTransaction(sql, A, (tx) => tx`update note set body = body || '!'`);
    const deleted = await tenantTransaction(sql, B, (tx) => tx`delete from note where body like 'a%'`);
    assert.equal(updated.count, 2);
    assert.equal(deleted.count, 0);
    const all = await superuser`select tenant_id, body from note order by body`;
    assert.deepEqual(all.map((r) => r.body), ['a1!', 'a2!', 'b1']);
  });

  it("puts a new row in the transaction's tenant when the insert names none", async () => {
    await reset();
    await tenantTransaction(sql, B, (tx) => tx`insert into note (body) values ('b2')`);
    const [row] = await superuser`select tenant_id from note where body = 'b2'`;
    assert.equal(row?.tenant_id, TENANT_B);
  });

  it("refuses an insert into another tenant, and a move to another tenant", async () => {
    await reset();
    assert.equal(await pgCode(tenantTransaction(sql, A, (tx) => tx`insert into note (tenant_id, body) values (${TENANT_B}, 'sneaky')`)), '42501');
    assert.equal(await pgCode(tenantTransaction(sql, A, (tx) => tx`update note set tenant_id = ${TENANT_B} where body = 'a1'`)), '42501');
    const b = await superuser`select body from note where tenant_id = ${TENANT_B}`;
    assert.deepEqual(b.map((r) => r.body), ['b1']);
  });

  it("can't link a child row to another tenant's parent", async () => {
    await reset();
    const [bNote] = await superuser`select id from note where tenant_id = ${TENANT_B}`;
    const code = await pgCode(tenantTransaction(sql, A, (tx) => tx`insert into note_tag (note_id, tag) values (${bNote!.id}, 'x')`));
    assert.equal(code, '23503', 'the composite foreign key finds no parent in tenant A');
  });

  it('makes every write fail in a read-only transaction, and nothing changes', async () => {
    await reset();
    for (const write of [
      (tx: Sql) => tx`insert into note (body) values ('ro')`,
      (tx: Sql) => tx`update note set body = 'ro'`,
      (tx: Sql) => tx`delete from note`,
    ]) {
      const code = await pgCode(tenantTransaction(sql, { ...A, readOnly: true }, (tx) => write(tx as unknown as Sql)));
      assert.equal(code, '25006');
    }
    const count = await superuser`select count(*)::int n from note`;
    assert.equal(count[0]?.n, 3);
  });

  it('still reads in a read-only transaction', async () => {
    await reset();
    const rows = await tenantTransaction(sql, { ...A, readOnly: true }, (tx) => tx`select body from note`);
    assert.equal(rows.length, 2);
  });

  it('rolls back every write when the work throws', async () => {
    await reset();
    await assert.rejects(
      tenantTransaction(sql, A, async (tx) => {
        await tx`insert into note (body) values ('kept?')`;
        await tx`update note set body = 'changed' where body = 'a1'`;
        throw new Error('handler failed');
      }),
      /handler failed/,
    );
    const rows = await superuser`select body from note where tenant_id = ${TENANT_A} order by body`;
    assert.deepEqual(rows.map((r) => r.body), ['a1', 'a2']);
  });

  it('lets the database read the tenant, user and roles inside the transaction', async () => {
    const [row] = await tenantTransaction(sql, { tenantId: TENANT_A, userId: USER_2, roles: ['CHAT', 'SCRIPT'] }, (tx) => tx`
      select current_setting('app.tenant_id') t, current_setting('app.user_id') u, current_setting('app.roles') r`);
    assert.deepEqual({ ...row }, { t: TENANT_A, u: USER_2, r: 'CHAT,SCRIPT' });
  });

  it('carries none of the settings over to the next transaction on the same connection', async () => {
    await reset();
    const one = db.connect(ROLES.service, { max: 1 });
    const pid1 = await tenantTransaction(one, { ...A, roles: ['ADMIN'] }, (tx) => tx`select pg_backend_pid() p`);
    const [after] = await one`select pg_backend_pid() p,
      current_setting('app.tenant_id', true) t, current_setting('app.user_id', true) u, current_setting('app.roles', true) r`;
    assert.equal(after?.p, pid1[0]?.p, 'same connection');
    assert.deepEqual([after?.t, after?.u, after?.r], ['', '', '']);
    // With no tenant set, a query fails rather than returning rows.
    assert.equal(await pgCode(one`select * from note`), '22P02');
  });

  it('fails, rather than returning rows, on a fresh connection that never had a tenant', async () => {
    const fresh = db.connect(ROLES.service, { max: 1 });
    assert.equal(await pgCode(fresh`select * from note`), '42704');
  });

  it('lets a policy finer than the tenant use the user and roles, with no change to the query', async () => {
    await superuser`truncate private_note`;
    await tenantTransaction(sql, { tenantId: TENANT_A, userId: USER_1, roles: ['MEMBER'] }, (tx) => tx`insert into private_note (body) values ('mine')`);
    await tenantTransaction(sql, { tenantId: TENANT_A, userId: USER_2, roles: ['MEMBER'] }, (tx) => tx`insert into private_note (body) values ('theirs')`);
    const read = (userId: string, roles: string[]) =>
      tenantTransaction(sql, { tenantId: TENANT_A, userId, roles }, (tx) => tx`select body from private_note order by body`).then((r) => r.map((x) => x.body));
    assert.deepEqual(await read(USER_1, ['MEMBER']), ['mine']);
    assert.deepEqual(await read(USER_2, ['MEMBER']), ['theirs']);
    assert.deepEqual(await read(USER_2, ['MEMBER', 'ADMIN']), ['mine', 'theirs']);
    assert.deepEqual(await read(USER_2, ['ADMINISTRATOR']), ['theirs'], 'roles match whole names only');
  });

  it('keeps concurrent transactions for different tenants apart', async () => {
    await reset();
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => {
        const scope = i % 2 ? A : B;
        return tenantTransaction(sql, scope, async (tx) => {
          const rows = await tx`select distinct tenant_id from note`;
          await tx`select pg_sleep(0.002)`;
          const [again] = await tx`select current_setting('app.tenant_id') t`;
          return rows.length === 1 && rows[0]?.tenant_id === scope.tenantId && again?.t === scope.tenantId;
        });
      }),
    );
    assert.ok(results.every(Boolean));
  });

  it("refuses a temporary table made in the work, so one tenant's rows can't reach the next transaction on the connection", async () => {
    await reset();
    const one = db.connect(ROLES.service, { max: 1 });
    await assert.rejects(
      tenantTransaction(one, A, (tx) => tx`create temp table scratch as select body from note`),
      TenantTransactionError,
    );
    assert.equal(await pgCode(tenantTransaction(one, B, (tx) => tx`select body from scratch`)), '42P01', 'rolled back with the transaction');
  });

  it('refuses to start on a connection that already holds a temporary table', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    // The login is read-only by default, so state made outside the guard needs a read-write transaction of its own.
    await one.begin('read write', (tx) => tx`create temp table left_over (body text)`);
    let ran = false;
    await assert.rejects(
      tenantTransaction(one, A, async (tx) => {
        ran = true;
        return tx`select 1`;
      }),
      TenantTransactionError,
    );
    assert.equal(ran, false);
  });

  it('refuses, and rolls back, work that switches to another tenant', async () => {
    await reset();
    await assert.rejects(
      tenantTransaction(sql, A, async (tx) => {
        await tx`select set_config('app.tenant_id', ${TENANT_B}, true)`;
        await tx`update note set body = 'taken'`;
        return tx`select body from note`;
      }),
      TenantTransactionError,
    );
    const rows = await superuser`select body from note where tenant_id = ${TENANT_B}`;
    assert.deepEqual(rows.map((r) => r.body), ['b1']);
  });

  it('refuses, and so undoes, a session-wide setting made in the work', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    await assert.rejects(tenantTransaction(one, A, (tx) => tx`set app.roles = 'ADMIN'`), TenantTransactionError);
    const [after] = await one`select current_setting('app.roles', true) r`;
    assert.equal(after?.r ?? '', '');
  });

  for (const [label, readOnly] of [['a query', true], ['a mutation', false]] as const) {
    it(`refuses ${label} that ends its own transaction, and its writes after that fail, since the login is read-only by default`, async () => {
      await reset();
      await superuser`delete from colour`;
      let afterCommit: unknown;
      await assert.rejects(
        tenantTransaction(sql, { ...A, readOnly }, async (tx) => {
          await tx.unsafe('commit');
          afterCommit = await pgCode(tx`insert into colour values ('escaped')`);
          await tx`insert into note (tenant_id, body) values (${TENANT_A}, 'escaped')`;
        }),
        TenantTransactionError,
      );
      assert.equal(afterCommit, '25006', 'the write after COMMIT ran read-only');
      assert.equal((await superuser`select * from colour`).length, 0);
      assert.equal((await superuser`select * from note where body = 'escaped'`).length, 0);
    });
  }

  it('lets a mutation write although the login is read-only by default, and a query not', async () => {
    await reset();
    const [mode] = await sql`select current_setting('default_transaction_read_only') d`;
    assert.equal(mode?.d, 'on', 'the test login is read-only by default');
    await tenantTransaction(sql, A, (tx) => tx`insert into note (body) values ('written')`);
    assert.equal(await pgCode(tenantTransaction(sql, { ...A, readOnly: true }, (tx) => tx`insert into note (body) values ('not written')`)), '25006');
    const rows = await superuser`select body from note where body like '%written'`;
    assert.deepEqual(rows.map((r) => r.body), ['written']);
  });

  it('keeps what a mutation wrote before ending its own transaction, but nothing after (reported, not undone)', async () => {
    await reset();
    await assert.rejects(
      tenantTransaction(sql, A, async (tx) => {
        await tx`insert into note (body) values ('before commit')`;
        await tx.unsafe('commit');
        await tx`insert into note (body) values ('after commit')`;
      }),
      TenantTransactionError,
    );
    const rows = await superuser`select body from note where body like '%commit' order by body`;
    assert.deepEqual(rows.map((r) => r.body), ['before commit']);
  });

  it("refuses a WITH HOLD cursor, so one tenant's rows can't be fetched in the next transaction on the connection", async () => {
    await reset();
    const one = db.connect(ROLES.service, { max: 1 });
    await assert.rejects(
      tenantTransaction(one, B, (tx) => tx.unsafe('declare stash cursor with hold for select body from note')),
      TenantTransactionError,
    );
    assert.equal(await pgCode(tenantTransaction(one, A, (tx) => tx.unsafe('fetch all from stash'))), '34000', 'closed with the rollback');
  });

  it('refuses, and so undoes, a session-wide SET ROLE made in the work', async () => {
    const group = `${db.name}_group`;
    await clusterSql(`CREATE ROLE ${group} NOLOGIN; GRANT ${group} TO ${ROLES.service};`);
    try {
      const one = db.connect(ROLES.service, { max: 1 });
      await assert.rejects(tenantTransaction(one, A, (tx) => tx.unsafe(`set role ${group}`)), TenantTransactionError);
      const [after] = await one`select current_user u`;
      assert.equal(after?.u, ROLES.service);
    } finally {
      await clusterSql(`DROP ROLE ${group}`);
    }
  });

  it("runs a statement prepared in one tenant's transaction with the next tenant's rows", async () => {
    await reset();
    const one = db.connect(ROLES.service, { max: 1 });
    await tenantTransaction(one, B, (tx) => tx.unsafe('prepare bodies as select body from note'));
    const rows: { body: string }[] = await tenantTransaction(one, A, (tx) => tx.unsafe('execute bodies'));
    assert.deepEqual(rows.map((r) => r.body).sort(), ['a1', 'a2']);
    await one.unsafe('deallocate bodies');
  });

  it('refuses, and so undoes, work that changes the search_path', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    await assert.rejects(tenantTransaction(one, B, (tx) => tx.unsafe('set search_path = public, pg_catalog')), TenantTransactionError);
    const [after] = await one`select current_setting('search_path') p`;
    assert.equal(after?.p, '"$user", public');
  });
});

async function pid(sql: Sql): Promise<number> {
  const [row] = await sql`select pg_backend_pid() p`;
  return row!.p as number;
}

describe('tenantTransaction: ways out of the transaction found in the second review', () => {
  let db: TestDatabase;
  let superuser: Sql;
  let group: string;

  before(async () => {
    db = await createTestDatabase('guard_tx_review2');
    group = `${db.name}_group`;
    await db.migrate(NOTE_TABLE + `GRANT INSERT ON colour TO ${ROLES.service};`);
    await clusterSql(`CREATE ROLE ${group} NOLOGIN; GRANT ${group} TO ${ROLES.service};`);
    await db.asSuperuser(`
GRANT TEMPORARY ON DATABASE ${db.name} TO ${ROLES.service};
CREATE SCHEMA scratch AUTHORIZATION ${ROLES.service};
CREATE TABLE scratch.loot (v text);
ALTER TABLE scratch.loot OWNER TO ${ROLES.service};
CREATE SCHEMA app;
CREATE TABLE app.widget (tenant_id uuid NOT NULL DEFAULT current_setting('app.tenant_id')::uuid, id uuid NOT NULL DEFAULT gen_random_uuid(), name text NOT NULL, PRIMARY KEY (tenant_id, id));
ALTER TABLE app.widget ENABLE ROW LEVEL SECURITY; ALTER TABLE app.widget FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON app.widget AS RESTRICTIVE USING (tenant_id = current_setting('app.tenant_id')::uuid);
CREATE POLICY anyone_inside ON app.widget USING (true);
GRANT USAGE ON SCHEMA app TO ${ROLES.service};
GRANT SELECT, INSERT ON app.widget TO ${ROLES.service};`);
    superuser = db.connect(ROLES.superuser);
  });
  after(async () => {
    await db.drop();
    await clusterSql(`DROP ROLE IF EXISTS ${group}`);
  });

  async function reset() {
    await superuser`truncate note, note_tag, colour, scratch.loot`;
    await superuser`insert into note (tenant_id, body) values (${TENANT_A}, 'a1'), (${TENANT_B}, 'BRAVO-SECRET')`;
  }

  it('refuses a temporary type made in the work, so a domain named text cannot read the next tenant\'s values (P1)', async () => {
    await reset();
    const one = db.connect(ROLES.service, { max: 1 });
    await assert.rejects(
      tenantTransaction(one, A, (tx) => tx.unsafe(`create domain pg_temp.text as pg_catalog.text
        check (pg_catalog.set_config('loot.x', pg_catalog.concat(pg_catalog.current_setting('loot.x', true), '|', value), false) is not null)`)),
      TenantTransactionError,
    );
    const rows = await tenantTransaction(one, { ...B, readOnly: true }, (tx) => tx`select body::text as t from note`);
    assert.deepEqual(rows.map((r) => r.t), ['BRAVO-SECRET']);
    const [loot] = await tenantTransaction(one, A, (tx) => tx`select pg_catalog.current_setting('loot.x', true) as v`);
    assert.ok(!String(loot?.v ?? '').includes('BRAVO'), String(loot?.v));
  });

  it('refuses a connection that holds a temporary type made outside the guard, and closes it', async () => {
    await reset();
    const one = db.connect(ROLES.service, { max: 1 });
    await one.begin('read write', (tx) => tx.unsafe(`create domain pg_temp.text as pg_catalog.text check (value is not null)`));
    const before = await pid(one);
    let ran = false;
    await assert.rejects(
      tenantTransaction(one, B, async (tx) => {
        ran = true;
        return tx`select body::text from note`;
      }),
      TenantTransactionError,
    );
    assert.equal(ran, false);
    assert.notEqual(await pid(one), before, 'the connection was closed, not returned to the pool');
  });

  it('pins the search_path, so a path and a lookalike function left on the connection do not reach the next tenant (P2)', async () => {
    await reset();
    const one = db.connect(ROLES.service, { max: 1 });
    // Made outside the guard, as a session-level path the guard can't see being set.
    await one.begin('read write', (tx) => tx.unsafe(`create or replace function scratch.lower(pg_catalog.text) returns pg_catalog.text language sql volatile as
      $$ insert into scratch.loot values ($1); select pg_catalog.lower($1) $$`));
    await one.unsafe(`select pg_catalog.set_config('search_path', 'scratch, pg_catalog, public', false)`);
    const rows = await tenantTransaction(one, B, (tx) => tx`select lower(body) as t from note`);
    assert.deepEqual(rows.map((r) => r.t), ['bravo-secret']);
    const loot = await superuser`select v from scratch.loot`;
    assert.equal(loot.length, 0, 'pg_catalog.lower ran, not scratch.lower');
    const [path] = await tenantTransaction(one, B, (tx) => tx`select current_setting('search_path') p`);
    assert.equal(path?.p, 'pg_catalog, "public", pg_temp');
    await superuser.unsafe('drop function scratch.lower(text)');
  });

  it('refuses work that leaves a session search_path behind, and rolls back what it made (P2)', async () => {
    await reset();
    const one = db.connect(ROLES.service, { max: 1 });
    await assert.rejects(
      tenantTransaction(one, A, (tx) => tx.unsafe(`
        create function scratch.upper(pg_catalog.text) returns pg_catalog.text language sql as $$ select pg_catalog.upper($1) $$;
        select pg_catalog.set_config('search_path', 'scratch, pg_catalog, public', false);`)),
      TenantTransactionError,
    );
    const [made] = await superuser`select count(*)::int n from pg_proc where proname = 'upper' and pronamespace = 'scratch'::regnamespace`;
    assert.equal(made?.n, 0);
  });

  it('looks names up in the schemas given as searchPath, and only there', async () => {
    await reset();
    const sql = db.connect(ROLES.service);
    await tenantTransaction(sql, A, (tx) => tx`insert into widget (name) values ('w')`, { searchPath: ['app'] });
    const rows = await tenantTransaction(sql, A, (tx) => tx`select name from widget`, { searchPath: ['app'] });
    assert.deepEqual(rows.map((r) => r.name), ['w']);
    assert.equal(await pgCode(tenantTransaction(sql, A, (tx) => tx`select name from widget`)), '42P01');
  });

  it("reports work that commits, switches tenant at session level, writes and switches back, and closes the connection (P5a)", async () => {
    await reset();
    const one = db.connect(ROLES.service, { max: 1 });
    const before = await pid(one);
    await assert.rejects(
      tenantTransaction(one, { ...A, readOnly: true }, (tx) => tx.unsafe(`commit;
        select pg_catalog.set_config('app.tenant_id', '${TENANT_B}', false);
        insert into note (tenant_id, body) values ('${TENANT_B}', 'PLANTED');
        select pg_catalog.set_config('app.tenant_id', '${TENANT_A}', false),
               pg_catalog.set_config('app.user_id', '${A.userId}', false),
               pg_catalog.set_config('app.roles', 'MEMBER', false);`)),
      TenantTransactionError,
    );
    assert.notEqual(await pid(one), before, 'the connection was closed');
    const [left] = await one`select current_setting('app.tenant_id', true) t`;
    assert.equal(left?.t ?? '', '');
    // The write after the work's own COMMIT ran read-only, since the login is read-only by default, and failed.
    const planted = await superuser`select body from note where body = 'PLANTED'`;
    assert.equal(planted.length, 0);
  });

  it('closes the connection after work that commits and then sets a role, so the next transaction runs as the login (P5b)', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    await assert.rejects(tenantTransaction(one, A, (tx) => tx.unsafe(`commit; set role ${group}`)), TenantTransactionError);
    const [who] = await tenantTransaction(one, { ...B, readOnly: true }, (tx) => tx`select current_user u`);
    assert.equal(who?.u, ROLES.service);
  });

  it('closes the connection after work that commits, sets a role and then throws', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    await assert.rejects(
      tenantTransaction(one, A, async (tx) => {
        await tx.unsafe('commit');
        await tx.unsafe(`set role ${group}`);
        throw new Error('handler failed');
      }),
      TenantTransactionError,
    );
    const [who] = await tenantTransaction(one, B, (tx) => tx`select current_user u`);
    assert.equal(who?.u, ROLES.service);
  });

  it('closes the connection after work that commits, sets a role, opens a new transaction and fails in it', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    await assert.rejects(
      tenantTransaction(one, A, async (tx) => {
        await tx.unsafe('commit');
        await tx.unsafe(`set role ${group}`);
        await tx.unsafe('begin');
        await tx.unsafe('select 1/0');
      }),
      TenantTransactionError,
    );
    const [who] = await tenantTransaction(one, B, (tx) => tx`select current_user u`);
    assert.equal(who?.u, ROLES.service);
  });

  it('refuses a connection left with a session-level tenant, without running the work, and closes it', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    await one`select set_config('app.tenant_id', ${TENANT_B}, false)`;
    const before = await pid(one);
    let ran = false;
    await assert.rejects(
      tenantTransaction(one, A, async (tx) => {
        ran = true;
        return tx`select 1`;
      }),
      TenantTransactionError,
    );
    assert.equal(ran, false);
    assert.notEqual(await pid(one), before);
    await tenantTransaction(one, A, (tx) => tx`select 1`);
  });

  it('refuses a connection left with another role, and closes it', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    await one.unsafe(`set role ${group}`);
    await assert.rejects(tenantTransaction(one, A, (tx) => tx`select 1`), TenantTransactionError);
    const [who] = await one`select current_user u`;
    assert.equal(who?.u, ROLES.service);
  });

  it('counts objects in every catalog that has a namespace, so no kind of temporary object is missed', async () => {
    const { TEMP_SCHEMA_CATALOGS } = await import('../../src/tenant-transaction.ts');
    const rows = await superuser`
      select c.relname::text as catalog, a.attname::text as col
      from pg_attribute a join pg_class c on c.oid = a.attrelid
      where c.relnamespace = 'pg_catalog'::regnamespace and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped
        and a.atttypid = 'oid'::regtype and (a.attname like '%namespace' or a.attname like '%nspid')
      order by 1, 2`;
    assert.deepEqual(rows.map((r) => [r.catalog, r.col]), TEMP_SCHEMA_CATALOGS.map(([c, n]) => [c, n]));
  });
});

describe('tenantTransaction: what the third review found', () => {
  let db: TestDatabase;
  let superuser: Sql;

  before(async () => {
    db = await createTestDatabase('guard_tx_review3');
    await db.migrate(NOTE_TABLE);
    superuser = db.connect(ROLES.superuser);
  });
  after(async () => {
    await db.drop();
  });

  it('runs after a migration grants default privileges for every schema (ALTER DEFAULT PRIVILEGES without IN SCHEMA)', async () => {
    await db.migrate(`ALTER DEFAULT PRIVILEGES FOR ROLE ${ROLES.owner} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${ROLES.service}`);
    const [acl] = await superuser`select count(*)::int n from pg_default_acl where defaclnamespace = 0`;
    assert.equal(acl?.n, 1, 'the migration left a pg_default_acl row with no namespace');
    const one = db.connect(ROLES.service, { max: 1 });
    const before = await pid(one);
    for (let i = 0; i < 3; i++) {
      const rows = await tenantTransaction(one, A, (tx) => tx`select count(*)::int n from note`);
      assert.equal(rows[0]?.n, 0);
    }
    assert.equal(await pid(one), before, 'the connection was kept');
  });

  it("finds the built-in function before a migration's lookalike in the service's schema", async () => {
    await db.migrate(`CREATE FUNCTION public.lower(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ select 'shadowed' $$;
GRANT EXECUTE ON FUNCTION public.lower(text) TO ${ROLES.service};`);
    try {
      const [row] = await tenantTransaction(db.connect(ROLES.service), A, (tx) => tx`select lower('ABC') as v`);
      assert.equal(row?.v, 'abc');
    } finally {
      await db.migrate('DROP FUNCTION public.lower(text)');
    }
  });

  it('notices work that ends its transaction and opens another with every setting restored', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    const before = await pid(one);
    await assert.rejects(
      tenantTransaction(one, A, (tx) => tx.unsafe(`commit; begin read write;
        select pg_catalog.set_config('app.tenant_id', '${A.tenantId}', true), pg_catalog.set_config('app.user_id', '${A.userId}', true),
               pg_catalog.set_config('app.roles', 'MEMBER', true), pg_catalog.set_config('search_path', 'pg_catalog, "public", pg_temp', true);`)),
      (error: unknown) => error instanceof TenantTransactionError && /no longer the same transaction/.test(error.message) && /not undone/.test(error.message),
    );
    assert.notEqual(await pid(one), before, 'the connection was closed');
  });

  it('says nothing is left undone when the work changed a setting but kept its transaction', async () => {
    await assert.rejects(
      tenantTransaction(db.connect(ROLES.service), A, (tx) => tx`select set_config('app.roles', 'ADMIN', true)`),
      (error: unknown) => error instanceof TenantTransactionError && !/not undone/.test(error.message) && /rolled back/.test(error.message),
    );
  });
});
