import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { assertTenantWall, TenantWallError, type WallGap } from '../../src/index.ts';
import { createTestDatabase, clusterSql, ROLES, type TestDatabase } from '../support/cluster.ts';
import { wallGaps } from '../support/wall.ts';
import { NOTE_TABLE, PRIVATE_NOTE_TABLE, TENANT_A } from '../support/fixtures.ts';

const TENANT = "current_setting('app.tenant_id')::uuid";

/** RLS enabled and forced, the wall, and an open permissive policy: everything a tenant table needs but its keys. */
function walled(table: string): string {
  return `
ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON ${table} AS RESTRICTIVE USING (tenant_id = ${TENANT});
CREATE POLICY anyone_inside ON ${table} USING (true);
GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO ${ROLES.service};`;
}

function has(gaps: WallGap[], check: string, object: string): boolean {
  return gaps.some((g) => g.check === check && (g.object === object || g.object.startsWith(`${object}.`)));
}

function describeGaps(gaps: WallGap[]): string {
  return gaps.map((g) => g.message).join('\n') || '(none)';
}

describe('assertTenantWall: tables', () => {
  let db: TestDatabase;

  before(async () => {
    db = await createTestDatabase('guard_wall_tables');
    await db.asSuperuser('CREATE EXTENSION btree_gist');
    await db.migrate(NOTE_TABLE + PRIVATE_NOTE_TABLE);
  });
  after(async () => {
    await db.drop();
  });

  it('finds no gap in tables written the framework way, as the service login', async () => {
    const gaps = await wallGaps(db.connect(ROLES.service));
    assert.deepEqual(gaps, [], describeGaps(gaps));
    assert.equal(await assertTenantWall(db.connect(ROLES.service)), undefined);
  });

  describe('with broken tables added', () => {
    let gaps: WallGap[];
    before(async () => {
      await db.migrate(`
CREATE TABLE t_no_force (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
ALTER TABLE t_no_force ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON t_no_force AS RESTRICTIVE USING (tenant_id = ${TENANT});
CREATE POLICY anyone_inside ON t_no_force USING (true);

CREATE TABLE t_no_rls (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));

CREATE TABLE t_permissive_only (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
ALTER TABLE t_permissive_only ENABLE ROW LEVEL SECURITY;
ALTER TABLE t_permissive_only FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_only ON t_permissive_only USING (tenant_id = ${TENANT});

CREATE TABLE t_wall_typo (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
ALTER TABLE t_wall_typo ENABLE ROW LEVEL SECURITY;
ALTER TABLE t_wall_typo FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON t_wall_typo AS RESTRICTIVE USING (tenant_id = current_setting('app.tenant')::uuid);
CREATE POLICY anyone_inside ON t_wall_typo USING (true);

CREATE TABLE t_wall_for_one_role (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
ALTER TABLE t_wall_for_one_role ENABLE ROW LEVEL SECURITY;
ALTER TABLE t_wall_for_one_role FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON t_wall_for_one_role AS RESTRICTIVE TO ${ROLES.service} USING (tenant_id = ${TENANT});
CREATE POLICY anyone_inside ON t_wall_for_one_role USING (true);

CREATE TABLE t_wall_reads_only (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
ALTER TABLE t_wall_reads_only ENABLE ROW LEVEL SECURITY;
ALTER TABLE t_wall_reads_only FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON t_wall_reads_only AS RESTRICTIVE FOR SELECT USING (tenant_id = ${TENANT});
CREATE POLICY anyone_inside ON t_wall_reads_only USING (true);

CREATE TABLE t_wall_open_writes (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
ALTER TABLE t_wall_open_writes ENABLE ROW LEVEL SECURITY;
ALTER TABLE t_wall_open_writes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON t_wall_open_writes AS RESTRICTIVE USING (tenant_id = ${TENANT}) WITH CHECK (true);
CREATE POLICY anyone_inside ON t_wall_open_writes USING (true);

CREATE TABLE t_pk_id_only (tenant_id uuid NOT NULL, id uuid PRIMARY KEY);
ALTER TABLE t_pk_id_only ENABLE ROW LEVEL SECURITY;
ALTER TABLE t_pk_id_only FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON t_pk_id_only AS RESTRICTIVE USING (tenant_id = ${TENANT}) WITH CHECK (tenant_id = ${TENANT});
CREATE POLICY anyone_inside ON t_pk_id_only USING (true);

CREATE TABLE t_no_pk (tenant_id uuid NOT NULL, id uuid NOT NULL);
ALTER TABLE t_no_pk ENABLE ROW LEVEL SECURITY;
ALTER TABLE t_no_pk FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON t_no_pk AS RESTRICTIVE USING (tenant_id = ${TENANT});
CREATE POLICY anyone_inside ON t_no_pk USING (true);

CREATE TABLE t_unique_no_tenant (tenant_id uuid NOT NULL, id uuid NOT NULL, code text NOT NULL, PRIMARY KEY (tenant_id, id), UNIQUE (code));
CREATE UNIQUE INDEX t_unique_no_tenant_id_code ON t_unique_no_tenant (id, code);
ALTER TABLE t_unique_no_tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE t_unique_no_tenant FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON t_unique_no_tenant AS RESTRICTIVE USING (tenant_id = ${TENANT});
CREATE POLICY anyone_inside ON t_unique_no_tenant USING (true);

CREATE TABLE t_exclusion_no_tenant (tenant_id uuid NOT NULL, id uuid NOT NULL, during tstzrange NOT NULL,
  PRIMARY KEY (tenant_id, id), EXCLUDE USING gist (during WITH &&));
ALTER TABLE t_exclusion_no_tenant ENABLE ROW LEVEL SECURITY;
ALTER TABLE t_exclusion_no_tenant FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON t_exclusion_no_tenant AS RESTRICTIVE USING (tenant_id = ${TENANT});
CREATE POLICY anyone_inside ON t_exclusion_no_tenant USING (true);

CREATE TABLE t_fk_single (tenant_id uuid NOT NULL, id uuid NOT NULL, parent_id uuid REFERENCES t_pk_id_only (id), PRIMARY KEY (tenant_id, id));
ALTER TABLE t_fk_single ENABLE ROW LEVEL SECURITY;
ALTER TABLE t_fk_single FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON t_fk_single AS RESTRICTIVE USING (tenant_id = ${TENANT});
CREATE POLICY anyone_inside ON t_fk_single USING (true);

CREATE TABLE t_fk_crossed (tenant_id uuid NOT NULL, id uuid NOT NULL, other_tenant uuid NOT NULL, note_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, id), FOREIGN KEY (other_tenant, note_id) REFERENCES note (tenant_id, id));
ALTER TABLE t_fk_crossed ENABLE ROW LEVEL SECURITY;
ALTER TABLE t_fk_crossed FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_wall ON t_fk_crossed AS RESTRICTIVE USING (tenant_id = ${TENANT});
CREATE POLICY anyone_inside ON t_fk_crossed USING (true);

CREATE TABLE t_unique_include (tenant_id uuid NOT NULL, id uuid NOT NULL, code text NOT NULL, PRIMARY KEY (tenant_id, id));
CREATE UNIQUE INDEX t_unique_include_code ON t_unique_include (code) INCLUDE (tenant_id);${walled('t_unique_include')}

CREATE TABLE t_exclusion_not_equal (tenant_id uuid NOT NULL, id uuid NOT NULL, during tstzrange NOT NULL,
  PRIMARY KEY (tenant_id, id), EXCLUDE USING gist (tenant_id WITH <>, during WITH &&));${walled('t_exclusion_not_equal')}

CREATE TABLE t_keys_ok (tenant_id uuid NOT NULL, id uuid NOT NULL, code text NOT NULL, during tstzrange NOT NULL,
  PRIMARY KEY (tenant_id, id), EXCLUDE USING gist (tenant_id WITH =, during WITH &&));
CREATE UNIQUE INDEX t_keys_ok_code ON t_keys_ok (tenant_id, code) INCLUDE (during);${walled('t_keys_ok')}

CREATE TABLE t_index_referenced (tenant_id uuid NOT NULL, id uuid NOT NULL, code text NOT NULL, PRIMARY KEY (tenant_id, id));
CREATE UNIQUE INDEX t_index_referenced_code ON t_index_referenced (code);${walled('t_index_referenced')}
CREATE TABLE t_refers_to_index (tenant_id uuid NOT NULL, id uuid NOT NULL, code text REFERENCES t_index_referenced (code), PRIMARY KEY (tenant_id, id));${walled('t_refers_to_index')}

CREATE TABLE g_inherited (id uuid NOT NULL, body text);
CREATE TABLE t_inherits_global (tenant_id uuid NOT NULL, PRIMARY KEY (tenant_id, id)) INHERITS (g_inherited);${walled('t_inherits_global')}
CREATE TABLE t_inherits_tenant () INHERITS (t_inherits_global);
ALTER TABLE t_inherits_tenant ADD PRIMARY KEY (tenant_id, id);${walled('t_inherits_tenant')}

CREATE TABLE g_points_at_tenant (code text PRIMARY KEY, tenant_id_of_note uuid, note_id uuid,
  FOREIGN KEY (tenant_id_of_note, note_id) REFERENCES note (tenant_id, id));

CREATE VIEW v_no_invoker AS SELECT * FROM note;
CREATE VIEW v_invoker_off WITH (security_invoker = false) AS SELECT * FROM note;
CREATE VIEW v_nested_no_invoker AS SELECT * FROM note_view;
CREATE VIEW v_join_no_invoker AS SELECT c.code, n.body FROM colour c CROSS JOIN note n;
CREATE VIEW v_colour AS SELECT * FROM colour;
CREATE MATERIALIZED VIEW mv_note AS SELECT * FROM note WITH NO DATA;
`);
      gaps = await wallGaps(db.connect(ROLES.service));
    });

    const expected: [string, string, string][] = [
      ['rls_not_forced', 'public.t_no_force', 'a table without FORCE'],
      ['rls_not_enabled', 'public.t_no_rls', 'a table without row-level security'],
      ['no_restrictive_tenant_wall', 'public.t_no_rls', 'a table with no policies'],
      ['no_restrictive_tenant_wall', 'public.t_permissive_only', 'a tenant policy that is only permissive'],
      ['no_restrictive_tenant_wall', 'public.t_wall_typo', 'a wall reading a misspelt setting'],
      ['no_restrictive_tenant_wall', 'public.t_wall_for_one_role', 'a wall that applies to one role only'],
      ['no_restrictive_tenant_wall', 'public.t_wall_reads_only', 'a wall that covers reads but not writes'],
      ['no_restrictive_tenant_wall', 'public.t_wall_open_writes', 'a wall whose WITH CHECK lets any tenant in'],
      ['primary_key_without_tenant', 'public.t_pk_id_only', 'a primary key on id alone'],
      ['primary_key_without_tenant', 'public.t_no_pk', 'no primary key at all'],
      ['unique_without_tenant', 'public.t_unique_no_tenant', 'a unique constraint without the tenant'],
      ['unique_index_without_tenant', 'public.t_unique_no_tenant', 'a unique index without the tenant'],
      ['exclusion_without_tenant', 'public.t_exclusion_no_tenant', 'an exclusion constraint without the tenant'],
      ['foreign_key_without_tenant', 'public.t_fk_single', 'a single-column foreign key to a tenant table'],
      ['foreign_key_without_tenant', 'public.t_fk_crossed', "a foreign key mapping another column to the parent's tenant"],
      ['global_table_references_tenant_table', 'public.g_points_at_tenant', 'a global table referencing a tenant table'],
      ['unique_index_without_tenant', 'public.t_unique_include', 'a unique index with tenant_id only as an INCLUDE column'],
      ['exclusion_without_tenant', 'public.t_exclusion_not_equal', 'an exclusion constraint comparing tenant_id with <>'],
    ['unique_index_without_tenant', 'public.t_index_referenced.t_index_referenced_code', 'a unique index without the tenant that a foreign key points at'],
    ['foreign_key_without_tenant', 'public.t_refers_to_index', 'the foreign key that points at it'],
      ['global_table_inherited_by_tenant_table', 'public.g_inherited', 'a global table that a tenant table inherits from, at any depth'],
      ['view_without_security_invoker', 'public.v_no_invoker', 'a view without security_invoker'],
      ['view_without_security_invoker', 'public.v_invoker_off', 'a view with security_invoker = false'],
      ['view_without_security_invoker', 'public.v_nested_no_invoker', 'a view over an invoker view over a tenant table'],
      ['view_without_security_invoker', 'public.v_join_no_invoker', 'a view joining a tenant table to a global one'],
      ['materialized_view_over_tenant_table', 'public.mv_note', 'a materialized view over a tenant table'],
    ];
    for (const [check, object, label] of expected) {
      it(`finds ${label}`, () => {
        assert.ok(has(gaps, check, object), `expected ${check} on ${object}; found:\n${describeGaps(gaps)}`);
      });
    }

    it('reports nothing about the good tables, the global table or a view over it', () => {
      const good = ['note', 'note_tag', 'private_note', 'colour', 'note_view', 'v_colour', 't_keys_ok', 't_inherits_global', 't_inherits_tenant'].map((o) => `public.${o}`);
      const wrong = gaps.filter((g) => good.some((o) => g.object === o || g.object.startsWith(`${o}.`)));
      assert.deepEqual(wrong, []);
    });

    it('reports no login gap for the service login', () => {
      assert.deepEqual(gaps.filter((g) => g.kind === 'login'), []);
    });

    it('names the table and the gap in each message', () => {
      const gap = gaps.find((g) => g.check === 'rls_not_forced');
      assert.match(gap!.message, /^public\.t_no_force: row-level security is not forced/);
      assert.equal(gap!.kind, 'table');
      assert.equal(gap!.detail, null);
    });

    it('names a constraint or index as <table>.<its own name>', () => {
      const objects = (check: string) => gaps.filter((g) => g.check === check).map((g) => g.object);
      assert.ok(objects('unique_without_tenant').includes('public.t_unique_no_tenant.t_unique_no_tenant_code_key'));
      assert.ok(objects('unique_index_without_tenant').includes('public.t_unique_no_tenant.t_unique_no_tenant_id_code'));
      assert.ok(objects('foreign_key_without_tenant').includes('public.t_fk_single.t_fk_single_parent_id_fkey'));
      assert.ok(objects('exclusion_without_tenant').includes('public.t_exclusion_no_tenant.t_exclusion_no_tenant_during_excl'));
    });

    it('gives a detail only where the check has more to say', () => {
      const detail = (check: string, object: string) => gaps.find((g) => g.check === check && g.object === object)?.detail;
      assert.equal(detail('primary_key_without_tenant', 'public.t_pk_id_only'), 'id');
      assert.equal(detail('primary_key_without_tenant', 'public.t_no_pk'), 'no primary key');
      assert.equal(detail('no_restrictive_tenant_wall', 'public.t_no_rls'), 'no policies');
      assert.match(detail('no_restrictive_tenant_wall', 'public.t_permissive_only') ?? '', /tenant_only \(permissive, all commands\)/);
      for (const check of ['unique_without_tenant', 'unique_index_without_tenant', 'exclusion_without_tenant', 'foreign_key_without_tenant',
        'global_table_references_tenant_table', 'view_without_security_invoker', 'materialized_view_over_tenant_table', 'rls_not_enabled']) {
        assert.deepEqual(gaps.filter((g) => g.check === check).map((g) => g.detail).filter((d) => d !== null), [], check);
      }
    });

    it('sorts the gaps by check and then by object', () => {
      const keys = gaps.map((g) => [g.check, g.object]);
      const sorted = [...keys].sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : a[1]! < b[1]! ? -1 : a[1]! > b[1]! ? 1 : 0));
      assert.deepEqual(keys, sorted);
    });

    it('throws one error listing every gap from assertTenantWall', async () => {
      await assert.rejects(assertTenantWall(db.connect(ROLES.service)), (error: unknown) => {
        assert.ok(error instanceof TenantWallError);
        assert.equal(error.login, ROLES.service);
        assert.deepEqual(error.gaps, gaps);
        assert.equal(error.message, `The tenant wall has ${gaps.length} gaps, checked as login ${ROLES.service}:\n${gaps.map((g) => `- ${g.message}`).join('\n')}`);
        return true;
      });
    });

    it('names every tenant table under a global parent', () => {
      const gap = gaps.find((g) => g.check === 'global_table_inherited_by_tenant_table');
      assert.equal(gap?.detail, 'public.t_inherits_global,public.t_inherits_tenant');
    });

    it('checks every schema, and quotes names as Postgres would', async () => {
      await db.migrate(`
CREATE SCHEMA walled;
CREATE TABLE walled.thing (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
CREATE SCHEMA "Odd Schema";
CREATE TABLE "Odd Schema"."Odd.Table" (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id), "Code" text, CONSTRAINT "Odd Key" UNIQUE ("Code"));
CREATE TABLE "Odd Schema".plain (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));`);
      const all = await wallGaps(db.connect(ROLES.service));
      const objects = (check: string) => all.filter((g) => g.check === check).map((g) => g.object);
      assert.ok(objects('rls_not_enabled').includes('walled.thing'), describeGaps(all));
      assert.ok(objects('rls_not_enabled').includes('"Odd Schema"."Odd.Table"'), describeGaps(all));
      assert.ok(objects('rls_not_enabled').includes('"Odd Schema".plain'), describeGaps(all));
      assert.ok(objects('unique_without_tenant').includes('"Odd Schema"."Odd.Table".Odd Key'), describeGaps(all));
      assert.ok(objects('rls_not_enabled').includes('public.t_no_rls'), 'public tables are still checked');
    });
  });
});

describe('assertTenantWall: logins', () => {
  let db: TestDatabase;
  let prefix: string;
  const role = (name: string) => `${prefix}_${name}`;

  before(async () => {
    db = await createTestDatabase('guard_wall_logins');
    prefix = db.name;
    await db.migrate(NOTE_TABLE);
    await clusterSql(`
CREATE ROLE ${role('bypass')} LOGIN PASSWORD '${role('bypass')}' NOSUPERUSER BYPASSRLS;
CREATE ROLE ${role('in_owner')} LOGIN PASSWORD '${role('in_owner')}' NOSUPERUSER NOBYPASSRLS IN ROLE ${ROLES.owner};
CREATE ROLE ${role('privileged')} NOLOGIN BYPASSRLS;
CREATE ROLE ${role('in_privileged')} LOGIN PASSWORD '${role('in_privileged')}' NOSUPERUSER NOBYPASSRLS IN ROLE ${role('privileged')};
CREATE ROLE ${role('defaulted')} LOGIN PASSWORD '${role('defaulted')}' NOSUPERUSER NOBYPASSRLS;
ALTER ROLE ${role('defaulted')} SET app.tenant_id = '${TENANT_A}';
CREATE ROLE ${role('group')} NOLOGIN;
ALTER ROLE ${role('group')} IN DATABASE ${db.name} SET app.roles = 'ADMIN';
CREATE ROLE ${role('in_group')} LOGIN PASSWORD '${role('in_group')}' NOSUPERUSER NOBYPASSRLS IN ROLE ${role('group')};
CREATE ROLE ${role('upper_default')} LOGIN PASSWORD '${role('upper_default')}' NOSUPERUSER NOBYPASSRLS;
ALTER ROLE ${role('upper_default')} SET "APP.TENANT_ID" = '${TENANT_A}';
CREATE ROLE ${role('grant_all')} LOGIN PASSWORD '${role('grant_all')}' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE ${role('maker')} NOLOGIN;
CREATE ROLE ${role('in_maker')} LOGIN PASSWORD '${role('in_maker')}' NOSUPERUSER NOBYPASSRLS NOINHERIT IN ROLE ${role('maker')};
CREATE ROLE ${role('above_maker')} LOGIN PASSWORD '${role('above_maker')}' NOSUPERUSER NOBYPASSRLS IN ROLE ${role('in_maker')};
CREATE ROLE ${role('temp')} LOGIN PASSWORD '${role('temp')}' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE ${role('schema_owner')} LOGIN PASSWORD '${role('schema_owner')}' NOSUPERUSER NOBYPASSRLS;
`);
    await db.migrate(`
GRANT TRUNCATE ON note TO ${role('maker')};
GRANT CREATE ON SCHEMA public TO ${role('maker')};
GRANT CREATE ON DATABASE ${db.name} TO ${role('maker')};
GRANT TEMPORARY ON DATABASE ${db.name} TO ${role('temp')};`);
    await db.asSuperuser(`CREATE SCHEMA "Owned" AUTHORIZATION ${role('schema_owner')}`);
  });
  after(async () => {
    await db.drop();
    await clusterSql(
      ['schema_owner', 'temp', 'above_maker', 'in_maker', 'maker', 'grant_all', 'upper_default', 'in_group', 'group', 'defaulted', 'in_privileged', 'privileged', 'in_owner', 'bypass'].map((n) => `DROP ROLE IF EXISTS ${role(n)};`).join('\n'),
    );
  });

  async function loginGaps(login: string, options = {}) {
    const gaps = await wallGaps(db.connect(login, options));
    return gaps.filter((g) => g.kind === 'login');
  }

  it('finds a superuser login', async () => {
    const gaps = await loginGaps(ROLES.superuser);
    assert.ok(gaps.some((g) => g.check === 'login_is_superuser'), describeGaps(gaps));
    assert.ok(gaps.some((g) => g.check === 'login_bypasses_rls'), describeGaps(gaps));
  });

  it('finds a login with BYPASSRLS', async () => {
    const gaps = await loginGaps(role('bypass'));
    assert.deepEqual(gaps.map((g) => g.check), ['login_bypasses_rls']);
  });

  it('finds a login that owns a tenant table', async () => {
    const gaps = await loginGaps(ROLES.owner);
    assert.ok(has(gaps, 'login_owns_or_is_member_of_owner', 'public.note'), describeGaps(gaps));
  });

  it("finds that the database's owner may make schemas, tables in the public schema, temporary tables and truncate", async () => {
    const gaps = await loginGaps(ROLES.owner);
    const found = (check: string, object: string) => gaps.find((g) => g.check === check && g.object === object);
    assert.equal(found('login_can_create_schema', db.name)?.detail, ROLES.owner, describeGaps(gaps));
    assert.equal(found('login_can_create_temporary_tables', db.name)?.detail, ROLES.owner, describeGaps(gaps));
    assert.equal(found('login_can_create_in_schema', 'public')?.detail, 'pg_database_owner', describeGaps(gaps));
    assert.equal(found('login_can_truncate_tenant_table', 'public.note')?.detail, ROLES.owner, describeGaps(gaps));
  });

  it('finds what a role the login is a member of holds, even when the login does not inherit it', async () => {
    for (const login of [role('in_maker'), role('above_maker')]) {
      const gaps = await loginGaps(login);
      assert.deepEqual(
        gaps.map((g) => [g.check, g.object, g.detail]),
        [
          ['login_can_create_in_schema', 'public', role('maker')],
          ['login_can_create_schema', db.name, role('maker')],
          ['login_can_truncate_tenant_table', 'public.note', role('maker')],
        ],
        describeGaps(gaps),
      );
    }
  });

  it('finds a login that may create temporary tables', async () => {
    const gaps = await loginGaps(role('temp'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object, g.detail]), [['login_can_create_temporary_tables', db.name, role('temp')]], describeGaps(gaps));
  });

  it('finds a login that owns a schema, and quotes its name', async () => {
    const gaps = await loginGaps(role('schema_owner'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object, g.detail]), [['login_can_create_in_schema', '"Owned"', role('schema_owner')]], describeGaps(gaps));
  });

  it('finds a connection left running as another role than its login', async () => {
    const one = db.connect(role('in_group'), { max: 1 });
    await one.unsafe(`set role ${role('group')}`);
    const gaps = (await wallGaps(one)).filter((g) => g.check === 'login_role_switched');
    assert.deepEqual(gaps.map((g) => [g.kind, g.object, g.detail]), [['login', role('in_group'), role('group')]]);
    await assert.rejects(assertTenantWall(one), (error: unknown) => error instanceof TenantWallError && error.login === role('in_group'));
  });

  it('checks the login, not the role a privileged login was left running as', async () => {
    const one = db.connect(ROLES.superuser, { max: 1 });
    await one.unsafe(`set role ${ROLES.service}`);
    const gaps = await wallGaps(one);
    const checks = gaps.map((g) => g.check);
    assert.ok(checks.includes('login_role_switched') && checks.includes('login_is_superuser') && checks.includes('login_bypasses_rls'), describeGaps(gaps));
  });

  it('finds a login that belongs to the role owning a tenant table', async () => {
    const gaps = await loginGaps(role('in_owner'));
    assert.ok(has(gaps, 'login_owns_or_is_member_of_owner', 'public.note'), describeGaps(gaps));
    assert.equal(gaps.find((g) => g.check === 'login_owns_or_is_member_of_owner')?.detail, ROLES.owner);
  });

  it('finds a login that belongs to a role with BYPASSRLS', async () => {
    const gaps = await loginGaps(role('in_privileged'));
    assert.ok(gaps.some((g) => g.check === 'login_can_become_privileged_role' && g.object === role('privileged')), describeGaps(gaps));
  });

  it('finds a login granted ALL on a tenant table, because it can TRUNCATE', async () => {
    await db.migrate(`GRANT ALL ON note TO ${role('grant_all')};`);
    const gaps = await loginGaps(role('grant_all'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object, g.detail]), [['login_can_truncate_tenant_table', 'public.note', role('grant_all')]], describeGaps(gaps));
  });

  it('does not report a login with select, insert, update and delete', async () => {
    assert.ok(!(await loginGaps(ROLES.service)).some((g) => g.check === 'login_can_truncate_tenant_table'));
  });

  it('finds a default tenant set on the login itself', async () => {
    const gaps = await loginGaps(role('defaulted'));
    // The default applies to the session too, so that check fires as well.
    assert.deepEqual(
      gaps.map((g) => [g.check, g.object, g.detail]),
      [['login_has_app_setting_default', `all databases / ${role('defaulted')}`, null], ['session_has_app_setting', 'app.tenant_id', null]],
      describeGaps(gaps),
    );
  });

  it('finds an app.* default set on a role the login belongs to, in this database', async () => {
    const gaps = await loginGaps(role('in_group'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object, g.detail]), [['login_has_app_setting_default', `${db.name} / ${role('group')}`, null]], describeGaps(gaps));
  });

  it('finds an app.* default whose name was written in upper case', async () => {
    const gaps = await loginGaps(role('upper_default'));
    assert.ok(gaps.some((g) => g.check === 'login_has_app_setting_default'), describeGaps(gaps));
  });

  it('finds a tenant passed as a connection parameter', async () => {
    const gaps = await loginGaps(ROLES.service, { connection: { 'app.tenant_id': TENANT_A } });
    assert.deepEqual(gaps.map((g) => [g.check, g.object, g.detail]), [['session_has_app_setting', 'app.tenant_id', null]], describeGaps(gaps));
  });

  it('finds nothing for the plain service login', async () => {
    assert.deepEqual(await loginGaps(ROLES.service), []);
  });
});

describe('assertTenantWall: a database-wide default', () => {
  let db: TestDatabase;
  before(async () => {
    db = await createTestDatabase('guard_wall_dbdefault');
    await db.migrate(NOTE_TABLE);
    await db.asSuperuser(`ALTER DATABASE ${db.name} SET app.tenant_id = '${TENANT_A}'`);
  });
  after(async () => {
    await db.drop();
  });

  it('finds an app.* default that applies to every role in the database', async () => {
    const gaps = await wallGaps(db.connect(ROLES.service));
    assert.ok(gaps.some((g) => g.check === 'login_has_app_setting_default' && g.object === `${db.name} / all roles`), describeGaps(gaps));
  });
});

describe('assertTenantWall: a database where anyone may create temporary tables', () => {
  let db: TestDatabase;
  before(async () => {
    db = await createTestDatabase('guard_wall_temp');
    await db.migrate(NOTE_TABLE);
    await db.asSuperuser(`GRANT TEMPORARY ON DATABASE ${db.name} TO PUBLIC`);
  });
  after(async () => {
    await db.drop();
  });

  it('refuses the service login until TEMPORARY is revoked from PUBLIC', async () => {
    const gaps = await wallGaps(db.connect(ROLES.service));
    assert.deepEqual(gaps.map((g) => [g.check, g.kind, g.object, g.detail]), [['login_can_create_temporary_tables', 'login', db.name, 'PUBLIC']], describeGaps(gaps));
  });
});

describe('assertTenantWall: a tenant_id that is not a uuid, and tables in other schemas', () => {
  let db: TestDatabase;
  let gaps: WallGap[];
  before(async () => {
    db = await createTestDatabase('guard_wall_definer');
    await db.migrate(NOTE_TABLE);
    // A text tenant_id with an operator that always says yes prints exactly like the wall.
    await db.migrate(`
CREATE FUNCTION public.always_equal(text, uuid) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'select true';
CREATE OPERATOR public.= (leftarg = text, rightarg = uuid, function = public.always_equal);
CREATE TABLE t_text_tenant (tenant_id text NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));${walled('t_text_tenant')}

-- A partition, and an inheritance child, in another schema.
CREATE TABLE t_partitioned (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id)) PARTITION BY HASH (tenant_id);${walled('t_partitioned')}
CREATE SCHEMA parts;
CREATE TABLE parts.t_partition PARTITION OF t_partitioned FOR VALUES WITH (modulus 1, remainder 0);
CREATE TABLE parts.t_child (extra text) INHERITS (note);`);
    // A foreign table can't have row-level security.
    await db.asSuperuser(`
CREATE EXTENSION postgres_fdw;
CREATE SERVER elsewhere FOREIGN DATA WRAPPER postgres_fdw;
GRANT USAGE ON FOREIGN SERVER elsewhere TO ${ROLES.owner};`);
    await db.migrate(`CREATE FOREIGN TABLE t_foreign (tenant_id uuid NOT NULL, id uuid NOT NULL) SERVER elsewhere;`);
    gaps = await wallGaps(db.connect(ROLES.service));
  });
  after(async () => {
    await db.drop();
  });

  const expected: [string, string, string][] = [
    ['tenant_id_not_uuid', 'public.t_text_tenant', 'a tenant_id that is not a uuid'],
    ['rls_not_enabled', 'parts.t_partition', 'a partition in another schema'],
    ['rls_not_enabled', 'parts.t_child', 'an inheritance child in another schema'],
    ['rls_not_enabled', 'public.t_foreign', 'a foreign table with tenant_id'],
  ];
  for (const [check, object, label] of expected) {
    it(`finds ${label}`, () => {
      assert.ok(gaps.some((g) => g.check === check && g.object === object), `expected ${check} on ${object}; found:\n${describeGaps(gaps)}`);
    });
  }

  it('reports nothing about the walled tables', () => {
    const wrong = gaps.filter((g) => g.object === 'public.note' || g.object === 'public.t_partitioned');
    assert.deepEqual(wrong, []);
  });

  it('gives the type of a tenant_id that is not a uuid', () => {
    assert.equal(gaps.find((g) => g.check === 'tenant_id_not_uuid')?.detail, 'text');
  });

  it("is not misled by a search_path, or a temporary table, left on the connection under a catalog table's name", async () => {
    await db.migrate(`
CREATE SCHEMA decoy;
CREATE TABLE decoy.pg_class (LIKE pg_catalog.pg_class);
CREATE TABLE decoy.pg_policy (LIKE pg_catalog.pg_policy);
GRANT USAGE ON SCHEMA decoy TO ${ROLES.service};
GRANT SELECT ON ALL TABLES IN SCHEMA decoy TO ${ROLES.service};
GRANT TEMPORARY ON DATABASE ${db.name} TO ${ROLES.service};`);
    const one = db.connect(ROLES.service, { max: 1 });
    await one.unsafe('set search_path = decoy, pg_catalog; create temp table pg_namespace (like pg_catalog.pg_namespace); create temp table pg_constraint (like pg_catalog.pg_constraint)');
    const left = await wallGaps(one);
    const expectedObjects = gaps.filter((g) => g.kind === 'table').map((g) => `${g.check} ${g.object}`);
    assert.deepEqual(left.filter((g) => g.kind === 'table').map((g) => `${g.check} ${g.object}`), expectedObjects);
    assert.ok(left.some((g) => g.check === 'login_can_create_temporary_tables'));
  });
});

describe('assertTenantWall: a materialized view over a global materialized view', () => {
  let db: TestDatabase;
  before(async () => {
    db = await createTestDatabase('guard_wall_global_mv');
    await db.migrate(`${NOTE_TABLE}
CREATE MATERIALIZED VIEW colour_mv AS SELECT code FROM colour;
CREATE MATERIALIZED VIEW colour_mv_2 AS SELECT code FROM colour_mv;
CREATE MATERIALIZED VIEW note_mv AS SELECT body FROM note WITH NO DATA;
CREATE MATERIALIZED VIEW note_mv_2 AS SELECT body FROM note_mv WITH NO DATA;`);
  });
  after(async () => {
    await db.drop();
  });

  it('reports only those that keep tenant rows', async () => {
    const gaps = await wallGaps(db.connect(ROLES.service));
    assert.deepEqual(gaps.filter((g) => g.check === 'materialized_view_over_tenant_table').map((g) => g.object), ['public.note_mv', 'public.note_mv_2']);
  });
});
