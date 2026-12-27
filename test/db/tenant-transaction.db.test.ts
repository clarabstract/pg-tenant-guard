import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from 'postgres';
import { tenantTransaction, TenantTransactionError } from '../../src/index.ts';
import { createTestDatabase, clusterSql, ROLES, type TestDatabase } from '../support/cluster.ts';
import { NOTE_TABLE, PRIVATE_NOTE_TABLE, TENANT_A, TENANT_B, USER_1, USER_2 } from '../support/fixtures.ts';

const A = { tenantId: TENANT_A, userId: USER_1, roles: ['MEMBER'] };
const B = { tenantId: TENANT_B, userId: USER_2, roles: ['MEMBER'] };

async function reason(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'resolved';
  } catch (error) {
    return error instanceof TenantTransactionError ? error.reason : `another error: ${String(error)}`;
  }
}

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
    // The service login may create temporary tables here, which the wall check would refuse,
    // so that the tests can show what a transaction does about one.
    await db.migrate(NOTE_TABLE + PRIVATE_NOTE_TABLE + `GRANT INSERT ON colour TO ${ROLES.service}; GRANT TEMPORARY ON DATABASE ${db.name} TO ${ROLES.service};`);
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

  it("can't be made read-write again by the work", async () => {
    await reset();
    const code = await pgCode(tenantTransaction(sql, { ...A, readOnly: true }, async (tx) => {
      await tx.unsafe('set transaction read write');
      await tx`delete from note`;
    }));
    assert.equal(code, '25001');
    const count = await superuser`select count(*)::int n from note`;
    assert.equal(count[0]?.n, 3);
  });

  it('refuses a sequence change and a schema change in a read-only transaction', async () => {
    await db.migrate(`CREATE SEQUENCE IF NOT EXISTS counter; GRANT USAGE ON SEQUENCE counter TO ${ROLES.service};`);
    assert.equal(await pgCode(tenantTransaction(sql, { ...A, readOnly: true }, (tx) => tx`select nextval('counter')`)), '25006');
    assert.equal(await pgCode(tenantTransaction(sql, { ...A, readOnly: true }, (tx) => tx.unsafe('comment on table note is null'))), '25006');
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
    // 42704: the setting was never made. Through a transaction-mode pooler the backend may have
    // run a tenant's transaction before, which leaves the setting empty (22P02 on the uuid cast).
    // Either way the query fails and returns no rows.
    assert.ok(['42704', '22P02'].includes((await pgCode(fresh`select * from note`)) ?? ''));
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
    assert.equal(await reason(tenantTransaction(one, A, (tx) => tx`create temp table scratch as select body from note`)), 'temporary_table_left');
    assert.equal(await pgCode(tenantTransaction(one, B, (tx) => tx`select body from scratch`)), '42P01', 'rolled back with the transaction');
  });

  it('refuses a temporary table made ON COMMIT DROP, and accepts work that drops the one it made', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    assert.equal(await reason(tenantTransaction(one, A, (tx) => tx.unsafe('create temp table scratch (body text) on commit drop'))), 'temporary_table_left');
    assert.equal(await reason(tenantTransaction(one, A, (tx) => tx.unsafe('create temp table scratch (body text); drop table scratch'))), 'resolved');
  });

  it("reads the real table, not a temporary one of the same name an earlier client left on the connection", async () => {
    await reset();
    const one = db.connect(ROLES.service, { max: 1 });
    await one.unsafe(`create temp table note (body text); insert into note values ('left behind')`);
    let seen: string[] = [];
    const outcome = await reason(tenantTransaction(one, A, async (tx) => {
      seen = (await tx`select body from note order by body`).map((r) => r.body as string);
    }));
    assert.deepEqual(seen, ['a1', 'a2']);
    assert.equal(outcome, 'temporary_table_left', 'and refuses, because the temporary table is still in the session');
    await one.unsafe('drop table pg_temp.note');
  });

  it("resolves names in the scope's schemas, whatever search_path an earlier client left on the connection", async () => {
    await reset();
    await db.migrate(`
CREATE SCHEMA IF NOT EXISTS decoy;
CREATE TABLE IF NOT EXISTS decoy.note (body text);
TRUNCATE decoy.note;
INSERT INTO decoy.note VALUES ('decoy');
GRANT USAGE ON SCHEMA decoy TO ${ROLES.service};
GRANT SELECT ON decoy.note TO ${ROLES.service};`);
    const one = db.connect(ROLES.service, { max: 1 });
    await one.unsafe('set search_path = decoy');
    const bodies = (scope: object) => tenantTransaction(one, { ...A, ...scope }, (tx) => tx`select body from note order by body`).then((rows) => rows.map((r) => r.body));
    assert.deepEqual(await bodies({}), ['a1', 'a2'], 'the default is public');
    assert.deepEqual(await bodies({ schemas: ['public', 'decoy'] }), ['a1', 'a2']);
    assert.deepEqual(await bodies({ schemas: ['decoy', 'public'] }), ['decoy']);
    assert.deepEqual(await bodies({ schemas: ['no_such_schema', 'public'] }), ['a1', 'a2'], 'a schema that does not exist is skipped');
    const [path] = await tenantTransaction(one, { ...A, schemas: ['Odd one', 'public'] }, (tx) => tx`select current_setting('search_path') p`);
    assert.equal(path?.p, '"Odd one", "public", pg_temp');
    const [after] = await one`select current_setting('search_path') p`;
    assert.equal(after?.p, 'decoy', "the session's own search_path is back after the transaction");
  });

  it('refuses, and rolls back, work whose query failed even though the work caught the error', async () => {
    await reset();
    const code = await pgCode(tenantTransaction(sql, A, async (tx) => {
      await tx`update note set body = 'changed' where body = 'a1'`;
      await tx`select 1 / 0`.catch(() => {});
      return 'carried on';
    }));
    assert.equal(code, '25P02', 'the error Postgres gives the closing check, not the one the work caught');
    const rows = await superuser`select body from note where tenant_id = ${TENANT_A} order by body`;
    assert.deepEqual(rows.map((r) => r.body), ['a1', 'a2']);
  });

  it('refuses, and rolls back, work that switches to another tenant', async () => {
    await reset();
    const outcome = await reason(
      tenantTransaction(sql, A, async (tx) => {
        await tx`select set_config('app.tenant_id', ${TENANT_B}, true)`;
        await tx`update note set body = 'taken'`;
        return tx`select body from note`;
      }),
    );
    assert.equal(outcome, 'scope_changed');
    const rows = await superuser`select body from note where tenant_id = ${TENANT_B}`;
    assert.deepEqual(rows.map((r) => r.body), ['b1']);
  });

  it('refuses, and so undoes, a session-wide setting made in the work', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    assert.equal(await reason(tenantTransaction(one, A, (tx) => tx`set app.roles = 'ADMIN'`)), 'scope_changed');
    const [after] = await one`select current_setting('app.roles', true) r`;
    assert.equal(after?.r ?? '', '');
  });

  it("refuses a WITH HOLD cursor, so one tenant's rows can't be fetched in the next transaction on the connection", async () => {
    await reset();
    const one = db.connect(ROLES.service, { max: 1 });
    assert.equal(await reason(tenantTransaction(one, B, (tx) => tx.unsafe('declare stash cursor with hold for select body from note'))), 'held_cursor_left');
    assert.equal(await pgCode(tenantTransaction(one, A, (tx) => tx.unsafe('fetch all from stash'))), '34000', 'closed with the rollback');
  });

  it("runs a statement prepared in one tenant's transaction with the next tenant's rows", async () => {
    await reset();
    const one = db.connect(ROLES.service, { max: 1 });
    await tenantTransaction(one, B, (tx) => tx.unsafe('prepare bodies as select body from note'));
    const rows: { body: string }[] = await tenantTransaction(one, A, (tx) => tx.unsafe('execute bodies'));
    assert.deepEqual(rows.map((r) => r.body).sort(), ['a1', 'a2']);
    await one.unsafe('deallocate bodies');
  });
});

async function pid(sql: Sql): Promise<number> {
  const [row] = await sql`select pg_backend_pid() p`;
  return row!.p as number;
}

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

  it('notices work that ends its transaction and opens another with every setting restored', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    await assert.rejects(
      tenantTransaction(one, A, (tx) => tx.unsafe(`commit; begin read write;
        select pg_catalog.set_config('app.tenant_id', '${A.tenantId}', true), pg_catalog.set_config('app.user_id', '${A.userId}', true),
               pg_catalog.set_config('app.roles', 'MEMBER', true);`)),
      (error: unknown) => error instanceof TenantTransactionError && error.reason === 'transaction_ended' && /not undone/.test(error.message),
    );
  });

  it('notices work that commits or rolls back and does nothing after, and does not undo what it wrote before', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    await superuser`truncate note, note_tag`;
    assert.equal(await reason(tenantTransaction(one, A, (tx) => tx.unsafe(`insert into note (body) values ('kept'); commit`))), 'transaction_ended');
    assert.equal(await reason(tenantTransaction(one, A, (tx) => tx.unsafe(`insert into note (body) values ('dropped'); rollback`))), 'transaction_ended');
    const rows = await superuser`select body from note`;
    assert.deepEqual(rows.map((r) => r.body), ['kept']);
    await superuser`truncate note, note_tag`;
  });

  it("refuses work that rolls back through the client's own tx.rollback()", async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    type Client = { rollback(): Promise<void>; prepare(name: string): void };
    const rolledBack = (after: (tx: Sql) => Promise<unknown>) =>
      reason(tenantTransaction(one, A, async (tx) => {
        await tx`insert into note (body) values ('gone')`;
        await (tx as unknown as Client).rollback();
        return after(tx as unknown as Sql);
      }));
    assert.equal(await rolledBack(async () => 'nothing after'), 'transaction_ended');
    assert.equal(await rolledBack((tx) => tx`select 1`.catch(() => 'caught')), 'transaction_ended');
    const rows = await superuser`select body from note`;
    assert.deepEqual(rows.map((r) => r.body), []);
    const again = await tenantTransaction(one, A, (tx) => tx`select count(*)::int n from note`);
    assert.equal(again[0]?.n, 0, 'the connection is still usable');
  });

  it('refuses a tx.rollback() that comes after the work has resolved, whenever it comes, and keeps what was written', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    await superuser`truncate note, note_tag`;
    const codes: unknown[] = [];
    let refused = 0;
    for (let turns = 0; turns < 60; turns++) {
      let called: Promise<void> | undefined;
      let finished = false;
      const outcome = await reason(tenantTransaction(one, A, async (tx) => {
        await tx`insert into note (body) values (${`late ${turns}`})`;
        // Called a growing number of event-loop turns after the work resolves: during the closing check, the commit, and after.
        called = (async () => {
          for (let i = 0; i <= turns; i++) await new Promise((resolve) => setImmediate(resolve));
          if (!finished) refused++;
          await (tx as unknown as { rollback(): Promise<void> }).rollback();
        })().catch((error) => void codes.push(error.code));
      }));
      finished = true;
      await called;
      assert.equal(outcome, 'resolved');
    }
    assert.ok(refused > 0, 'some came before the transaction had ended');
    assert.deepEqual(codes, Array(60).fill('UNSAFE_TRANSACTION'));
    const [found] = await superuser`select count(*)::int n from note where body like 'late %'`;
    assert.equal(found?.n, 60);
    await superuser`truncate note, note_tag`;
  });

  it('refuses work that asks the client to prepare the transaction instead of committing it', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    await assert.rejects(
      tenantTransaction(one, A, async (tx) => {
        await tx`insert into note (body) values ('prepared?')`;
        (tx as unknown as { prepare(name: string): void }).prepare('held');
      }),
      /can not be prepared/,
    );
    const [found] = await superuser`select (select count(*)::int from note) notes, (select count(*)::int from pg_prepared_xacts where gid = 'held') held`;
    assert.deepEqual({ ...found }, { notes: 0, held: 0 });
  });

  it("rejects with the work's own error when that is the aborted-transaction error of a later query", async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    let later: unknown;
    await assert.rejects(
      tenantTransaction(one, A, async (tx) => {
        await tx`select 1 / 0`.catch(() => {});
        try {
          await tx`select 1`;
        } catch (error) {
          later = error;
          throw error;
        }
      }),
      (error: unknown) => error === later && (error as { code?: string }).code === '25P02',
    );
  });

  it('says nothing is left undone when the work changed a setting but kept its transaction', async () => {
    await assert.rejects(
      tenantTransaction(db.connect(ROLES.service), A, (tx) => tx`select set_config('app.roles', 'ADMIN', true)`),
      (error: unknown) => error instanceof TenantTransactionError && error.reason === 'scope_changed' && !/not undone/.test(error.message) && /rolled back/.test(error.message),
    );
  });

  it('runs the work as the login itself, whatever role an earlier client left the connection running as', async () => {
    const login = `${db.name}_switcher`;
    const other = `${db.name}_other`;
    await clusterSql(`CREATE ROLE ${other} NOLOGIN; CREATE ROLE ${login} LOGIN PASSWORD '${login}' NOSUPERUSER NOBYPASSRLS IN ROLE ${other};`);
    try {
      await db.migrate(`GRANT SELECT ON note TO ${login};`);
      const one = db.connect(login, { max: 1 });
      await one.unsafe(`set role ${other}`);
      const [inside] = await tenantTransaction(one, A, (tx) => tx`select current_user::text c, session_user::text s, (select count(*)::int from note) n`);
      assert.deepEqual({ ...inside }, { c: login, s: login, n: 0 });
      const [after] = await one`select current_user::text c`;
      assert.equal(after?.c, other, "the session's own role is back after the transaction");
      await one.end();
    } finally {
      await db.migrate(`REVOKE ALL ON note FROM ${login};`);
      await clusterSql(`DROP ROLE IF EXISTS ${login}; DROP ROLE IF EXISTS ${other};`);
    }
  });
});
