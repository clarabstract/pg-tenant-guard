import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { assertTenantWall, tenantTransaction, type SharedTable } from '../../src/index.ts';
import { createTestDatabase, ROLES, type TestDatabase } from '../support/cluster.ts';
import { wallGaps } from '../support/wall.ts';
import { NOTE_TABLE, sharedPolicies, TENANT_A, USER_1 } from '../support/fixtures.ts';

const TABLE = 'history.genre_change';
const HISTORY: SharedTable = { schema: 'history', name: 'genre_change', insert: 'triggers', update: [], delete: [] };
const GENRE: SharedTable = { name: 'genre', insert: ['EDITOR'], update: [], delete: [] };
const SCHEMA = `
CREATE SCHEMA history;
GRANT USAGE ON SCHEMA history TO ${ROLES.service};
CREATE TABLE ${TABLE} (id int PRIMARY KEY, code text);
ALTER TABLE ${TABLE} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${TABLE} FORCE ROW LEVEL SECURITY;
CREATE POLICY anyone_reads ON ${TABLE} FOR SELECT USING (true);
CREATE POLICY triggers_add ON ${TABLE} FOR INSERT WITH CHECK (pg_trigger_depth() > 0);
CREATE POLICY owner_removes ON ${TABLE} FOR DELETE TO CURRENT_USER USING (true);
GRANT SELECT, INSERT ON ${TABLE} TO ${ROLES.service};`;

describe('a shared table only triggers add to', () => {
  let db: TestDatabase;
  before(async () => {
    db = await createTestDatabase('guard_triggers');
    await db.migrate(`${NOTE_TABLE}${SCHEMA}`);
  });
  after(async () => {
    await db.drop();
  });

  /** The gaps, as `check object`, once `change` is made; the schema is put back afterwards. */
  async function gapsWith(change: string, { sharedTables = [HISTORY], asSuperuser = false } = {}): Promise<string[]> {
    await (asSuperuser ? db.asSuperuser(change) : db.migrate(change));
    try {
      return (await wallGaps(db.connect(ROLES.service), { sharedTables })).map((g) => `${g.check} ${g.object}`);
    } finally {
      await db.asSuperuser('DROP SCHEMA history CASCADE');
      await db.migrate(SCHEMA);
    }
  }
  const drop = (name: string) => `DROP POLICY ${name} ON ${TABLE};`;

  it('passes with and without the policy its owner removes rows by, and not undeclared', async () => {
    const sql = db.connect(ROLES.service);
    assert.equal(await assertTenantWall(sql, { sharedTables: [HISTORY] }), undefined);
    assert.deepEqual(await gapsWith(drop('owner_removes')), []);
    assert.deepEqual(await gapsWith('', { sharedTables: [] }), [`login_can_write_undeclared_table ${TABLE}`]);
  });

  it('takes a row from inside a trigger, none from a statement, and lets only its owner remove one', async () => {
    await db.migrate(`
CREATE TABLE genre (code text PRIMARY KEY);${sharedPolicies('genre', { insert: "'EDITOR'" })}
CREATE FUNCTION keep() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO ${TABLE} VALUES (1, new.code); RETURN null; END $$;
CREATE TRIGGER keep AFTER INSERT ON genre FOR EACH ROW EXECUTE FUNCTION keep();
GRANT UPDATE, DELETE ON ${TABLE} TO ${ROLES.service};`);
    const sql = db.connect(ROLES.service);
    const as = { tenantId: TENANT_A, userId: USER_1, roles: ['EDITOR'] };
    await assertTenantWall(sql, { sharedTables: [GENRE, HISTORY] });
    await tenantTransaction(sql, as, (tx) => tx`insert into genre values ('jazz')`);
    await assert.rejects(tenantTransaction(sql, as, (tx) => tx`insert into history.genre_change values (2, 'forged')`), { code: '42501' });
    const changed = await tenantTransaction(sql, as, async (tx) => [
      (await tx`update history.genre_change set code = 'x'`).count,
      (await tx`delete from history.genre_change`).count,
    ]);
    assert.deepEqual(changed, [0, 0]);
    assert.deepEqual([...(await sql`select id, code from history.genre_change`)], [{ id: 1, code: 'jazz' }]);
    assert.equal((await db.connect(ROLES.owner)`delete from history.genre_change`).count, 1);
    await db.migrate(`DROP TABLE genre; DROP FUNCTION keep(); REVOKE UPDATE, DELETE ON ${TABLE} FROM ${ROLES.service};`);
  });

  it('refuses other policies', async () => {
    const cases: Record<string, string> = {
      'no insert policy': drop('triggers_add'),
      'no select policy': drop('anyone_reads'),
      'any insert': `${drop('triggers_add')}CREATE POLICY a ON ${TABLE} FOR INSERT WITH CHECK (true);`,
      'insert at any depth': `${drop('triggers_add')}CREATE POLICY a ON ${TABLE} FOR INSERT WITH CHECK (pg_trigger_depth() >= 0);`,
      'insert or true': `${drop('triggers_add')}CREATE POLICY a ON ${TABLE} FOR INSERT WITH CHECK (pg_trigger_depth() > 0 OR true);`,
      "another schema's function": `CREATE FUNCTION history.pg_trigger_depth() RETURNS int LANGUAGE sql AS 'select 1'; ${drop('triggers_add')}
        CREATE POLICY a ON ${TABLE} FOR INSERT WITH CHECK (history.pg_trigger_depth() > 0);`,
      'a restrictive one': `${drop('triggers_add')}CREATE POLICY a ON ${TABLE} AS RESTRICTIVE FOR INSERT WITH CHECK (pg_trigger_depth() > 0);`,
      'a second insert policy': `CREATE POLICY a ON ${TABLE} FOR INSERT WITH CHECK (true);`,
      'delete by everyone': `${drop('owner_removes')}CREATE POLICY d ON ${TABLE} FOR DELETE USING (true);`,
      'delete by the login': `${drop('owner_removes')}CREATE POLICY d ON ${TABLE} FOR DELETE TO ${ROLES.service} USING (true);`,
      'delete by the owner and the login': `${drop('owner_removes')}CREATE POLICY d ON ${TABLE} FOR DELETE TO ${ROLES.owner}, ${ROLES.service} USING (true);`,
      'two delete policies': `CREATE POLICY d ON ${TABLE} FOR DELETE TO ${ROLES.owner} USING (true);`,
      'an update policy': `CREATE POLICY u ON ${TABLE} FOR UPDATE USING (true);`,
    };
    for (const [name, change] of Object.entries(cases)) {
      assert.deepEqual(await gapsWith(change), [`shared_table_policies_differ ${TABLE}`], name);
    }
  });

  it('allows the owner no policy of its own on a table that callers write to', async () => {
    const roles: SharedTable = { ...HISTORY, insert: ['EDITOR'] };
    const change = `${drop('triggers_add')}CREATE POLICY a ON ${TABLE} FOR INSERT WITH CHECK (string_to_array(current_setting('app.roles'), ',') && array['EDITOR']);`;
    assert.deepEqual(await gapsWith(change, { sharedTables: [roles] }), [`shared_table_policies_differ ${TABLE}`]);
    assert.deepEqual(await gapsWith(`${change}${drop('owner_removes')}`, { sharedTables: [roles] }), []);
  });

  it('is held to everything else a shared table is', async () => {
    assert.deepEqual(await gapsWith(`ALTER TABLE ${TABLE} DISABLE ROW LEVEL SECURITY`), [`rls_not_enabled ${TABLE}`]);
    assert.deepEqual(await gapsWith(`ALTER TABLE ${TABLE} NO FORCE ROW LEVEL SECURITY`), [`rls_not_forced ${TABLE}`]);
    assert.deepEqual(await gapsWith(`GRANT TRUNCATE ON ${TABLE} TO ${ROLES.service}`), [`login_can_truncate_shared_table ${TABLE}`]);
    assert.deepEqual(await gapsWith(`CREATE VIEW history.v AS SELECT * FROM ${TABLE}`), ['view_without_security_invoker history.v']);
    assert.deepEqual(await gapsWith(`CREATE TABLE history.child () INHERITS (${TABLE})`), [`shared_table_not_ordinary ${TABLE}`]);
    const owned = await gapsWith(`ALTER TABLE ${TABLE} OWNER TO ${ROLES.service}`, { asSuperuser: true });
    assert.ok(owned.includes(`login_owns_or_is_member_of_owner ${TABLE}`), owned.join('\n'));
  });
});
