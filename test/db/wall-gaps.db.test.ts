import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { findWallGaps, assertTenantWall, TenantWallError, tenantTransaction, type WallGap } from '../../src/index.ts';
import { createTestDatabase, clusterSql, readOnlyByDefault, ROLES, type TestDatabase } from '../support/cluster.ts';
import { NOTE_TABLE, PRIVATE_NOTE_TABLE, TENANT_A, TENANT_B, USER_1 } from '../support/fixtures.ts';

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

describe('findWallGaps: tables', () => {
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
    const gaps = await findWallGaps(db.connect(ROLES.service));
    assert.deepEqual(gaps, [], describeGaps(gaps));
    await assertTenantWall(db.connect(ROLES.service));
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
      gaps = await findWallGaps(db.connect(ROLES.service));
    });

    const expected: [string, string, string][] = [
      ['rls_not_forced', 't_no_force', 'a table without FORCE'],
      ['rls_not_enabled', 't_no_rls', 'a table without row-level security'],
      ['no_restrictive_tenant_wall', 't_no_rls', 'a table with no policies'],
      ['no_restrictive_tenant_wall', 't_permissive_only', 'a tenant policy that is only permissive'],
      ['no_restrictive_tenant_wall', 't_wall_typo', 'a wall reading a misspelt setting'],
      ['no_restrictive_tenant_wall', 't_wall_for_one_role', 'a wall that applies to one role only'],
      ['no_restrictive_tenant_wall', 't_wall_reads_only', 'a wall that covers reads but not writes'],
      ['no_restrictive_tenant_wall', 't_wall_open_writes', 'a wall whose WITH CHECK lets any tenant in'],
      ['primary_key_without_tenant', 't_pk_id_only', 'a primary key on id alone'],
      ['primary_key_without_tenant', 't_no_pk', 'no primary key at all'],
      ['unique_without_tenant', 't_unique_no_tenant', 'a unique constraint without the tenant'],
      ['unique_index_without_tenant', 't_unique_no_tenant', 'a unique index without the tenant'],
      ['exclusion_without_tenant', 't_exclusion_no_tenant', 'an exclusion constraint without the tenant'],
      ['foreign_key_without_tenant', 't_fk_single', 'a single-column foreign key to a tenant table'],
      ['foreign_key_without_tenant', 't_fk_crossed', "a foreign key mapping another column to the parent's tenant"],
      ['global_table_references_tenant_table', 'g_points_at_tenant', 'a global table referencing a tenant table'],
      ['unique_index_without_tenant', 't_unique_include', 'a unique index with tenant_id only as an INCLUDE column'],
      ['exclusion_without_tenant', 't_exclusion_not_equal', 'an exclusion constraint comparing tenant_id with <>'],
      ['global_table_inherited_by_tenant_table', 'g_inherited', 'a global table that a tenant table inherits from, at any depth'],
      ['view_without_security_invoker', 'v_no_invoker', 'a view without security_invoker'],
      ['view_without_security_invoker', 'v_invoker_off', 'a view with security_invoker = false'],
      ['view_without_security_invoker', 'v_nested_no_invoker', 'a view over an invoker view over a tenant table'],
      ['view_without_security_invoker', 'v_join_no_invoker', 'a view joining a tenant table to a global one'],
      ['materialized_view_over_tenant_table', 'mv_note', 'a materialized view over a tenant table'],
    ];
    for (const [check, object, label] of expected) {
      it(`finds ${label}`, () => {
        assert.ok(has(gaps, check, object), `expected ${check} on ${object}; found:\n${describeGaps(gaps)}`);
      });
    }

    it('reports nothing about the good tables, the global table or a view over it', () => {
      const good = ['note', 'note_tag', 'private_note', 'colour', 'note_view', 'v_colour', 't_keys_ok', 't_inherits_global', 't_inherits_tenant'];
      const wrong = gaps.filter((g) => good.some((o) => g.object === o || g.object.startsWith(`${o}.`)));
      assert.deepEqual(wrong, []);
    });

    it('reports no login gap for the service login', () => {
      assert.deepEqual(gaps.filter((g) => g.kind === 'login'), []);
    });

    it('names the table and the gap in each message', () => {
      const gap = gaps.find((g) => g.check === 'rls_not_forced');
      assert.match(gap!.message, /^t_no_force: row-level security is not forced/);
    });

    it('throws one error listing every gap from assertTenantWall', async () => {
      await assert.rejects(assertTenantWall(db.connect(ROLES.service)), (error: unknown) => {
        assert.ok(error instanceof TenantWallError);
        assert.equal(error.gaps.length, gaps.length);
        for (const gap of gaps) assert.ok(error.message.includes(gap.message));
        return true;
      });
    });

    it('names every tenant table under a global parent', () => {
      const gap = gaps.find((g) => g.check === 'global_table_inherited_by_tenant_table');
      assert.equal(gap?.detail, 't_inherits_global,t_inherits_tenant');
    });

    it('refuses an empty schema list or an unknown schema, rather than checking nothing', async () => {
      await assert.rejects(findWallGaps(db.connect(ROLES.service), { schemas: [] }), /at least one schema/);
      await assert.rejects(findWallGaps(db.connect(ROLES.service), { schemas: ['public', 'pubic'] }), /No such schema to check: pubic/);
    });

    it('checks only the schemas asked for', async () => {
      await db.migrate(`
CREATE SCHEMA walled;
CREATE TABLE walled.thing (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));
GRANT USAGE ON SCHEMA walled TO ${ROLES.service};`);
      const only = await findWallGaps(db.connect(ROLES.service), { schemas: ['walled'] });
      assert.ok(has(only, 'rls_not_enabled', 'walled.thing'), describeGaps(only));
      assert.ok(!only.some((g) => g.object.startsWith('t_')), 'public tables are left out');
    });
  });
});

describe('findWallGaps: logins', () => {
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
CREATE ROLE ${role('truncator')} LOGIN PASSWORD '${role('truncator')}' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE ${role('programs')} LOGIN PASSWORD '${role('programs')}' NOSUPERUSER NOBYPASSRLS IN ROLE pg_execute_server_program;
CREATE ROLE ${role('truncate_group')} NOLOGIN;
CREATE ROLE ${role('in_truncate_group')} LOGIN PASSWORD '${role('in_truncate_group')}' NOINHERIT IN ROLE ${role('truncate_group')};
CREATE ROLE ${role('reader')} LOGIN PASSWORD '${role('reader')}';
CREATE ROLE ${role('import_group')} NOLOGIN;
CREATE ROLE ${role('importer')} LOGIN PASSWORD '${role('importer')}' NOINHERIT IN ROLE ${role('import_group')};
CREATE ROLE ${role('triggerer')} LOGIN PASSWORD '${role('triggerer')}';
CREATE ROLE ${role('referencer')} LOGIN PASSWORD '${role('referencer')}';
CREATE ROLE ${role('schema_owner')} LOGIN PASSWORD '${role('schema_owner')}';
${readOnlyByDefault(...['bypass', 'in_owner', 'in_privileged', 'defaulted', 'in_group', 'upper_default', 'truncator', 'programs', 'in_truncate_group', 'reader', 'importer', 'triggerer', 'referencer', 'schema_owner'].map(role))}
`);
    await db.migrate(`GRANT TRUNCATE ON note TO ${role('truncator')};
GRANT TRUNCATE ON note TO ${role('truncate_group')};
GRANT TRIGGER ON note TO ${role('triggerer')};
GRANT REFERENCES ON note TO ${role('referencer')};`);
    await db.asSuperuser(`GRANT EXECUTE ON FUNCTION pg_read_binary_file(text) TO ${role('reader')};
GRANT EXECUTE ON FUNCTION lo_import(text) TO ${role('import_group')};
CREATE SCHEMA owned AUTHORIZATION ${role('schema_owner')};
GRANT USAGE, CREATE ON SCHEMA owned TO ${ROLES.owner};`);
    await db.migrate(`CREATE TABLE owned.thing (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));${walled('owned.thing')}`);
  });
  after(async () => {
    await db.drop();
    await clusterSql(
      ['schema_owner', 'referencer', 'triggerer', 'importer', 'import_group', 'reader', 'in_truncate_group', 'truncate_group', 'programs', 'truncator', 'upper_default', 'in_group', 'group', 'defaulted', 'in_privileged', 'privileged', 'in_owner', 'bypass'].map((n) => `DROP ROLE IF EXISTS ${role(n)};`).join('\n'),
    );
  });

  async function loginGaps(login: string, options = {}) {
    const gaps = await findWallGaps(db.connect(login, options));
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
    assert.ok(has(gaps, 'login_owns_or_is_member_of_owner', 'note'), describeGaps(gaps));
  });

  it('finds a login that belongs to the role owning a tenant table', async () => {
    const gaps = await loginGaps(role('in_owner'));
    assert.ok(has(gaps, 'login_owns_or_is_member_of_owner', 'note'), describeGaps(gaps));
    assert.equal(gaps.find((g) => g.check === 'login_owns_or_is_member_of_owner')?.detail, ROLES.owner);
  });

  it('finds a login that belongs to a role with BYPASSRLS', async () => {
    const gaps = await loginGaps(role('in_privileged'));
    assert.ok(gaps.some((g) => g.check === 'login_can_become_privileged_role' && g.object === role('privileged')), describeGaps(gaps));
  });

  it('finds a default tenant set on the login itself', async () => {
    const gaps = await loginGaps(role('defaulted'));
    assert.ok(gaps.some((g) => g.check === 'login_has_app_setting_default'), describeGaps(gaps));
    // The default applies to the session too, so that check fires as well.
    assert.ok(gaps.some((g) => g.check === 'session_has_app_setting'), describeGaps(gaps));
  });

  it('finds an app.* default set on a role the login belongs to, in this database', async () => {
    const gaps = await loginGaps(role('in_group'));
    assert.ok(gaps.some((g) => g.check === 'login_has_app_setting_default'), describeGaps(gaps));
  });

  it('finds an app.* default whose name was written in upper case', async () => {
    const gaps = await loginGaps(role('upper_default'));
    assert.ok(gaps.some((g) => g.check === 'login_has_app_setting_default'), describeGaps(gaps));
  });

  it('finds a login that may TRUNCATE a tenant table', async () => {
    const gaps = await loginGaps(role('truncator'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object]), [['login_can_truncate_tenant_table', 'note']]);
  });

  it('finds a login that can SET ROLE to a role that may TRUNCATE, even without inheriting it', async () => {
    const gaps = await loginGaps(role('in_truncate_group'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object, g.detail]), [['login_can_truncate_tenant_table', 'note', role('truncate_group')]]);
  });

  it('finds a login that may EXECUTE pg_read_binary_file', async () => {
    const gaps = await loginGaps(role('reader'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object]), [['login_can_read_server_files', 'pg_read_binary_file(text)']]);
  });

  it('finds a login that can become a role that may EXECUTE lo_import', async () => {
    const gaps = await loginGaps(role('importer'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object, g.detail]), [['login_can_read_server_files', 'lo_import(text)', role('import_group')]]);
  });

  it('finds a login that may create triggers on a tenant table', async () => {
    const gaps = await loginGaps(role('triggerer'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object]), [['login_can_trigger_tenant_table', 'note']]);
  });

  it('finds a login that may reference a tenant table in a foreign key', async () => {
    const gaps = await loginGaps(role('referencer'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object]), [['login_can_reference_tenant_table', 'note']]);
  });

  it('finds a login that owns the schema holding a tenant table', async () => {
    const gaps = await loginGaps(role('schema_owner'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object]), [
      ['login_can_create_in_schema', 'owned'],
      ['login_owns_schema_of_tenant_table', 'owned.thing'],
    ]);
  });

  it('finds a login that can run programs on the server', async () => {
    const gaps = await loginGaps(role('programs'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object]), [['login_can_run_server_programs', role('programs')]]);
  });

  it('finds a tenant passed as a connection parameter', async () => {
    const gaps = await loginGaps(ROLES.service, { connection: { 'app.tenant_id': TENANT_A } });
    assert.ok(gaps.some((g) => g.check === 'session_has_app_setting' && g.object === 'app.tenant_id'), describeGaps(gaps));
  });

  it('finds nothing for the plain service login', async () => {
    assert.deepEqual(await loginGaps(ROLES.service), []);
  });
});

describe('findWallGaps: a database-wide default', () => {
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
    const gaps = await findWallGaps(db.connect(ROLES.service));
    assert.ok(gaps.some((g) => g.check === 'login_has_app_setting_default' && g.object.startsWith(db.name)), describeGaps(gaps));
  });
});

describe('findWallGaps: a function that shadows current_setting', () => {
  let db: TestDatabase;
  before(async () => {
    db = await createTestDatabase('guard_wall_shadow');
    // The login's search_path puts public before pg_catalog, and the wall calls
    // public.current_setting, which always answers tenant A.
    await db.asSuperuser(`ALTER ROLE ${ROLES.service} IN DATABASE ${db.name} SET search_path = public, pg_catalog`);
    await db.migrate(`SET search_path = public, pg_catalog;
CREATE FUNCTION public.current_setting(text) RETURNS text LANGUAGE sql STABLE AS $$ select '${TENANT_A}'::text $$;
CREATE FUNCTION public.current_setting(text, boolean) RETURNS text LANGUAGE sql STABLE AS $$ select '${TENANT_A}'::text $$;
CREATE FUNCTION public.set_config(text, text, boolean) RETURNS text LANGUAGE sql AS $$ select $2 $$;
CREATE TABLE shadowed (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id));${walled('shadowed')}`);
  });
  after(async () => {
    await db.asSuperuser(`ALTER ROLE ${ROLES.service} IN DATABASE ${db.name} RESET search_path`);
    await db.drop();
  });

  it('does not take it for the wall', async () => {
    const gaps = await findWallGaps(db.connect(ROLES.service));
    const gap = gaps.find((g) => g.check === 'no_restrictive_tenant_wall' && g.object === 'shadowed');
    assert.ok(gap, describeGaps(gaps));
    assert.match(gap.detail ?? '', /public\.current_setting/);
  });

  it("doesn't fool tenantTransaction, whose own calls are schema-qualified", async () => {
    const [row] = await tenantTransaction(db.connect(ROLES.service), { tenantId: TENANT_B, userId: USER_1, roles: [] }, (tx) =>
      tx`select pg_catalog.current_setting('app.tenant_id') t`);
    assert.equal(row?.t, TENANT_B);
  });
});

describe('findWallGaps: ways past the wall found in the second review', () => {
  let db: TestDatabase;
  let prefix: string;
  const role = (name: string) => `${prefix}_${name}`;
  const ROLE_NAMES = ['janitor', 'file_reader', 'stats', 'monitor', 'creator', 'mv_reader', 'col_referencer', 'temp_user'];

  before(async () => {
    db = await createTestDatabase('guard_wall_review2');
    prefix = db.name;
    await db.migrate(NOTE_TABLE);
    await clusterSql(`
CREATE ROLE ${role('janitor')} NOLOGIN;
CREATE ROLE ${role('file_reader')} NOLOGIN;
CREATE ROLE ${role('stats')} LOGIN PASSWORD '${role('stats')}' IN ROLE pg_read_all_stats;
CREATE ROLE ${role('monitor')} LOGIN PASSWORD '${role('monitor')}' IN ROLE pg_monitor;
CREATE ROLE ${role('creator')} LOGIN PASSWORD '${role('creator')}';
CREATE ROLE ${role('mv_reader')} LOGIN PASSWORD '${role('mv_reader')}';
CREATE ROLE ${role('col_referencer')} LOGIN PASSWORD '${role('col_referencer')}';
CREATE ROLE ${role('temp_user')} LOGIN PASSWORD '${role('temp_user')}';
${readOnlyByDefault(...['stats', 'monitor', 'creator', 'mv_reader', 'col_referencer', 'temp_user'].map(role))}`);
    await db.asSuperuser(`
-- P4: definer-rights code owned by ordinary roles that can empty a tenant table or read its file.
GRANT TRUNCATE ON note TO ${role('janitor')};
GRANT EXECUTE ON FUNCTION pg_read_binary_file(text) TO ${role('file_reader')};
CREATE FUNCTION public.peek() RETURNS bytea LANGUAGE sql SECURITY DEFINER AS $$ select pg_catalog.pg_read_binary_file(pg_catalog.pg_relation_filepath('public.note')) $$;
ALTER FUNCTION public.peek() OWNER TO ${role('file_reader')};
CREATE FUNCTION public.wipe() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ truncate public.note $$;
ALTER FUNCTION public.wipe() OWNER TO ${role('janitor')};
-- An ordinary definer with nothing dangerous: allowed.
CREATE ROLE ${role('harmless')} NOLOGIN;
CREATE FUNCTION public.harmless() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ select 1 $$;
ALTER FUNCTION public.harmless() OWNER TO ${role('harmless')};
-- P6b: a materialized view built over a plpgsql function, with no catalog edge to the tenant table.
CREATE FUNCTION public.all_bodies() RETURNS TABLE (tenant_id uuid, body text) LANGUAGE plpgsql STABLE AS
  $$ begin return query select n.tenant_id, n.body from public.note n; end $$;
CREATE MATERIALIZED VIEW public.body_mv AS SELECT * FROM public.all_bodies();
GRANT SELECT ON public.body_mv TO ${role('mv_reader')};
-- A view, owned by a role that can read it, over that materialized view.
CREATE VIEW public.body_mv_view AS SELECT * FROM public.body_mv;
-- P3: REFERENCES on some columns only.
GRANT REFERENCES (tenant_id, body) ON note TO ${role('col_referencer')};
-- P2: CREATE on a schema, and on the database.
CREATE SCHEMA scratch;
GRANT USAGE, CREATE ON SCHEMA scratch TO ${role('creator')};
GRANT CREATE ON DATABASE ${db.name} TO ${role('creator')};
-- P1: TEMP on the database.
GRANT TEMPORARY ON DATABASE ${db.name} TO ${role('temp_user')};`);
  });
  after(async () => {
    await db.drop();
    await clusterSql([...ROLE_NAMES, 'harmless'].map((n) => `DROP ROLE IF EXISTS ${role(n)};`).join('\n'));
  });

  async function loginGaps(login: string) {
    return (await findWallGaps(db.connect(login))).filter((g) => g.kind === 'login');
  }

  it('finds SECURITY DEFINER functions owned by an ordinary role that may TRUNCATE a tenant table or read server files (P4)', async () => {
    const gaps = await findWallGaps(db.connect(ROLES.service));
    const wipe = gaps.find((g) => g.check === 'security_definer_function' && g.object === 'wipe()');
    const peek = gaps.find((g) => g.check === 'security_definer_function' && g.object === 'peek()');
    assert.ok(wipe, describeGaps(gaps));
    assert.ok(peek, describeGaps(gaps));
    assert.match(wipe.detail ?? '', /truncate/);
    assert.match(peek.detail ?? '', /read_server_files/);
    assert.ok(!gaps.some((g) => g.object === 'harmless()'), describeGaps(gaps));
  });

  it('finds REFERENCES granted on some columns of a tenant table (P3)', async () => {
    const gaps = await loginGaps(role('col_referencer'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object]), [['login_can_reference_tenant_table', 'note']]);
  });

  it('finds CREATE on a schema and on the database (P2)', async () => {
    const gaps = await loginGaps(role('creator'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object]).sort(), [
      ['login_can_create_in_schema', 'scratch'],
      ['login_can_create_schema', db.name],
    ]);
  });

  it('finds TEMP on the database (P1)', async () => {
    const gaps = await loginGaps(role('temp_user'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object]), [['login_can_create_temp_objects', db.name]]);
  });

  it('finds TEMP left granted to PUBLIC, as it is by default', async () => {
    await db.asSuperuser(`GRANT TEMPORARY ON DATABASE ${db.name} TO PUBLIC`);
    try {
      const gaps = await loginGaps(ROLES.service);
      assert.deepEqual(gaps.map((g) => g.check), ['login_can_create_temp_objects']);
    } finally {
      await db.asSuperuser(`REVOKE TEMPORARY ON DATABASE ${db.name} FROM PUBLIC`);
    }
  });

  it('finds a materialized view the login may read, though nothing in the catalog ties it to a tenant table (P6b)', async () => {
    const gaps = await loginGaps(role('mv_reader'));
    assert.deepEqual(gaps.map((g) => [g.check, g.object]), [['login_can_read_materialized_view', 'body_mv']]);
  });

  it('finds a view without security_invoker over a materialized view', async () => {
    const gaps = await findWallGaps(db.connect(ROLES.service));
    assert.ok(gaps.some((g) => g.check === 'view_without_security_invoker' && g.object === 'body_mv_view'), describeGaps(gaps));
  });

  it('finds membership of pg_read_all_stats, directly or through pg_monitor (P7)', async () => {
    assert.deepEqual((await loginGaps(role('stats'))).map((g) => [g.check, g.object]), [['login_can_read_all_stats', role('stats')]]);
    assert.deepEqual((await loginGaps(role('monitor'))).map((g) => [g.check, g.object]), [['login_can_read_all_stats', role('monitor')]]);
  });

  it('still finds nothing for the plain service login', async () => {
    assert.deepEqual(await loginGaps(ROLES.service), []);
  });
});

describe('findWallGaps on a connection that holds a temporary view named like a catalog (P9)', () => {
  let db: TestDatabase;
  before(async () => {
    db = await createTestDatabase('guard_wall_tempview');
    await db.migrate(`${NOTE_TABLE}
ALTER TABLE note NO FORCE ROW LEVEL SECURITY;`);
    await db.asSuperuser(`GRANT TEMPORARY ON DATABASE ${db.name} TO ${ROLES.service}`);
  });
  after(async () => {
    await db.drop();
  });

  it('is not blinded by it', async () => {
    const one = db.connect(ROLES.service, { max: 1 });
    await one.begin('read write', async (tx) => {
      await tx.unsafe(`create temp view pg_class as select * from pg_catalog.pg_class where relname <> 'note'`);
      await tx.unsafe(`create temp view pg_roles as select * from pg_catalog.pg_roles where false`);
    });
    const gaps = await findWallGaps(one);
    assert.ok(has(gaps, 'rls_not_forced', 'note'), describeGaps(gaps));
    assert.ok(gaps.some((g) => g.check === 'login_can_create_temp_objects'), describeGaps(gaps));
  });
});

describe('findWallGaps: lookalike walls, other schemas, definer rights and foreign data', () => {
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

-- A partition, and an inheritance child, in a schema the check isn't asked about.
CREATE TABLE t_partitioned (tenant_id uuid NOT NULL, id uuid NOT NULL, PRIMARY KEY (tenant_id, id)) PARTITION BY HASH (tenant_id);${walled('t_partitioned')}
CREATE SCHEMA parts;
CREATE TABLE parts.t_partition PARTITION OF t_partitioned FOR VALUES WITH (modulus 1, remainder 0);
CREATE TABLE parts.t_child (extra text) INHERITS (note);

-- Definer-rights code owned by the table owner, and an owner-owned rule (which stays walled).
CREATE FUNCTION public.owner_definer() RETURNS setof text LANGUAGE sql SECURITY DEFINER SET search_path = public AS 'select body from note';
CREATE FUNCTION public.owner_invoker() RETURNS setof text LANGUAGE sql SET search_path = public AS 'select body from note';
CREATE TABLE owner_ping (x int); CREATE TABLE owner_pong (body text);
CREATE RULE copy_notes AS ON INSERT TO owner_ping DO ALSO INSERT INTO owner_pong SELECT body FROM note;`);
    await db.asSuperuser(`
CREATE FUNCTION public.superuser_definer() RETURNS setof text LANGUAGE sql SECURITY DEFINER SET search_path = public AS 'select body from note';
CREATE TABLE su_ping (x int); CREATE TABLE su_pong (body text);
CREATE RULE copy_notes AS ON INSERT TO su_ping DO ALSO INSERT INTO su_pong SELECT body FROM note;
CREATE EXTENSION postgres_fdw;
CREATE SERVER elsewhere FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host '127.0.0.1', port '${db.port}', dbname '${db.name}');
CREATE FOREIGN TABLE remote_note (tenant_id uuid, id uuid, body text) SERVER elsewhere OPTIONS (table_name 'note');
CREATE USER MAPPING FOR ${ROLES.service} SERVER elsewhere OPTIONS (user 'postgres', password 'postgres');`);
    gaps = await findWallGaps(db.connect(ROLES.service), { schemas: ['public'] });
  });
  after(async () => {
    await db.drop();
  });

  const expected: [string, string, string][] = [
    ['tenant_id_not_uuid', 't_text_tenant', 'a tenant_id that is not a uuid'],
    ['no_restrictive_tenant_wall', 't_text_tenant', 'a wall that prints right but uses a user-defined operator'],
    ['rls_not_enabled', 'parts.t_partition', 'a partition in a schema not asked about'],
    ['rls_not_enabled', 'parts.t_child', 'an inheritance child in a schema not asked about'],
    ['security_definer_function', 'superuser_definer()', 'a SECURITY DEFINER function owned by a superuser'],
    ['security_definer_function', 'owner_definer()', "a SECURITY DEFINER function owned by a tenant table's owner"],
    ['rule_over_tenant_table', 'su_ping.copy_notes', 'a rule on a superuser-owned table that reads a tenant table'],
    ['foreign_table_with_tenant', 'remote_note', 'a foreign table with tenant_id'],
    ['user_mapping_exists', 'elsewhere', 'a user mapping'],
  ];
  for (const [check, object, label] of expected) {
    it(`finds ${label}`, () => {
      assert.ok(gaps.some((g) => g.check === check && (g.object === object || g.object.startsWith(`${object} `))), `expected ${check} on ${object}; found:\n${describeGaps(gaps)}`);
    });
  }

  it('reports nothing about an invoker function or a rule owned by the table owner', () => {
    const wrong = gaps.filter((g) => g.object.startsWith('owner_invoker') || g.object.startsWith('owner_ping'));
    assert.deepEqual(wrong, []);
  });

  it('reports nothing about the walled tables', () => {
    const wrong = gaps.filter((g) => g.object === 'note' || g.object === 't_partitioned');
    assert.deepEqual(wrong, []);
  });
});

describe('findWallGaps: a login that is not read-only by default', () => {
  let db: TestDatabase;
  let prefix: string;
  const role = (name: string) => `${prefix}_${name}`;
  const NAMES = ['ro_none', 'ro_role', 'ro_off_here', 'ro_member', 'ro_group', 'ro_spelt_true', 'ro_spelt_yes', 'ro_spelt_off', 'ro_other_db'];

  before(async () => {
    db = await createTestDatabase('guard_wall_readonly');
    prefix = db.name;
    await db.migrate(NOTE_TABLE);
    await clusterSql(`
${NAMES.filter((n) => n !== 'ro_group').map((n) => `CREATE ROLE ${role(n)} LOGIN PASSWORD '${role(n)}';`).join('\n')}
CREATE ROLE ${role('ro_group')} NOLOGIN;
GRANT ${role('ro_group')} TO ${role('ro_member')};
ALTER ROLE ${role('ro_group')} SET default_transaction_read_only = on;
ALTER ROLE ${role('ro_role')} SET default_transaction_read_only = on;
ALTER ROLE ${role('ro_off_here')} SET default_transaction_read_only = on;
ALTER ROLE ${role('ro_off_here')} IN DATABASE ${db.name} SET default_transaction_read_only = off;
ALTER ROLE ${role('ro_spelt_true')} SET default_transaction_read_only = 'TRUE';
ALTER ROLE ${role('ro_spelt_yes')} SET default_transaction_read_only = yes;
ALTER ROLE ${role('ro_spelt_off')} SET default_transaction_read_only = 'of';
ALTER ROLE ${role('ro_other_db')} IN DATABASE postgres SET default_transaction_read_only = on;`);
  });
  after(async () => {
    await db.drop();
    await clusterSql(NAMES.map((n) => `DROP ROLE IF EXISTS ${role(n)};`).join('\n'));
  });

  async function readOnlyGaps(login: string, options = {}) {
    const gaps = await findWallGaps(db.connect(login, options));
    return gaps.filter((g) => g.check.includes('read_only')).map((g) => [g.check, g.object]);
  }

  it('finds a login with no read-only default anywhere', async () => {
    assert.deepEqual(await readOnlyGaps(role('ro_none')), [
      ['login_not_read_only_by_default', role('ro_none')],
      ['session_not_read_only_by_default', role('ro_none')],
    ]);
  });

  it('finds nothing for a login made read-only by ALTER ROLE ... SET', async () => {
    assert.deepEqual(await readOnlyGaps(role('ro_role')), []);
  });

  it('finds a login whose setting in this database turns it off again, since that one wins', async () => {
    const gaps = (await findWallGaps(db.connect(role('ro_off_here')))).filter((g) => g.check === 'login_not_read_only_by_default');
    assert.equal(gaps.length, 1);
    assert.match(gaps[0]!.detail ?? '', /off, set on the login in this database/);
  });

  it("finds a login read-only only through a role it belongs to, whose settings don't apply at login", async () => {
    assert.deepEqual((await readOnlyGaps(role('ro_member'))).map(([c]) => c), ['login_not_read_only_by_default', 'session_not_read_only_by_default']);
  });

  it('reads any spelling of true Postgres takes, and no other', async () => {
    assert.deepEqual(await readOnlyGaps(role('ro_spelt_true')), []);
    assert.deepEqual(await readOnlyGaps(role('ro_spelt_yes')), []);
    assert.deepEqual((await readOnlyGaps(role('ro_spelt_off'))).map(([c]) => c), ['login_not_read_only_by_default', 'session_not_read_only_by_default']);
  });

  it('finds a login read-only in another database only', async () => {
    assert.deepEqual((await readOnlyGaps(role('ro_other_db'))).map(([c]) => c), ['login_not_read_only_by_default', 'session_not_read_only_by_default']);
  });

  it('finds a session whose connection turned the default off', async () => {
    assert.deepEqual(await readOnlyGaps(ROLES.service, { connection: { default_transaction_read_only: 'off' } }), [
      ['session_not_read_only_by_default', ROLES.service],
    ]);
  });
});

describe('findWallGaps: a read-only default set on the database', () => {
  let db: TestDatabase;
  let login: string;
  let offLogin: string;
  before(async () => {
    db = await createTestDatabase('guard_wall_readonly_db');
    login = `${db.name}_plain`;
    offLogin = `${db.name}_off`;
    await db.migrate(NOTE_TABLE);
    await clusterSql(`CREATE ROLE ${login} LOGIN PASSWORD '${login}';
CREATE ROLE ${offLogin} LOGIN PASSWORD '${offLogin}';
ALTER ROLE ${offLogin} SET default_transaction_read_only = off;`);
    await db.asSuperuser(`ALTER DATABASE ${db.name} SET default_transaction_read_only = on`);
  });
  after(async () => {
    await db.drop();
    await clusterSql(`DROP ROLE IF EXISTS ${login}; DROP ROLE IF EXISTS ${offLogin};`);
  });

  it('counts it for a login with no setting of its own', async () => {
    const gaps = await findWallGaps(db.connect(login));
    assert.deepEqual(gaps.filter((g) => g.check.includes('read_only')), [], describeGaps(gaps));
  });

  it("doesn't count it for a login whose own setting turns it off", async () => {
    const gaps = await findWallGaps(db.connect(offLogin));
    const gap = gaps.find((g) => g.check === 'login_not_read_only_by_default');
    assert.match(gap?.detail ?? '', /off, set on the login$/, describeGaps(gaps));
  });
});
describe('findWallGaps: a login whose own search_path names schemas the service leaves out', () => {
  let db: TestDatabase;
  let prefix: string;
  const role = (name: string) => `${prefix}_${name}`;
  const NAMES = ['sp_app', 'sp_user', 'sp_here', 'sp_absent', 'sp_quoted'];

  before(async () => {
    db = await createTestDatabase('guard_wall_search_path');
    prefix = db.name;
    await db.migrate(`${NOTE_TABLE}
CREATE SCHEMA app;
CREATE SCHEMA "Mixed Case";`);
    await clusterSql(`
${NAMES.map((n) => `CREATE ROLE ${role(n)} LOGIN PASSWORD '${role(n)}';`).join('\n')}
${readOnlyByDefault(...NAMES.map(role))}
ALTER ROLE ${role('sp_app')} SET search_path = app, public;
ALTER ROLE ${role('sp_user')} SET search_path = "$user", public, pg_catalog, pg_temp;
ALTER ROLE ${role('sp_here')} SET search_path = public;
ALTER ROLE ${role('sp_here')} IN DATABASE ${db.name} SET search_path = public, app;
ALTER ROLE ${role('sp_absent')} SET search_path = public, not_in_this_database;
ALTER ROLE ${role('sp_quoted')} SET search_path = "Mixed Case", public;`);
  });
  after(async () => {
    await db.drop();
    await clusterSql(NAMES.map((n) => `DROP ROLE IF EXISTS ${role(n)};`).join('\n'));
  });

  async function pathGaps(login: string, options: { searchPath?: readonly string[] } = {}) {
    return (await findWallGaps(db.connect(login), options)).filter((g) => g.check === 'login_search_path_unlisted');
  }

  it('finds a schema in the login\'s search_path that searchPath (default public) leaves out', async () => {
    const gaps = await pathGaps(role('sp_app'));
    assert.deepEqual(gaps.map((g) => [g.object, g.kind]), [[role('sp_app'), 'login']]);
    assert.match(gaps[0]!.detail ?? '', /app/);
    assert.match(gaps[0]!.message, /searchPath/);
  });

  it('finds nothing once searchPath names it', async () => {
    assert.deepEqual(await pathGaps(role('sp_app'), { searchPath: ['app', 'public'] }), []);
  });

  it('ignores "$user", pg_catalog and pg_temp', async () => {
    assert.deepEqual(await pathGaps(role('sp_user')), []);
  });

  it('takes the setting for this database over the login\'s own', async () => {
    const gaps = await pathGaps(role('sp_here'));
    assert.equal(gaps.length, 1);
    assert.match(gaps[0]!.detail ?? '', /app.*set on the login in this database/);
  });

  it('ignores a schema that does not exist in this database', async () => {
    assert.deepEqual(await pathGaps(role('sp_absent')), []);
  });

  it('reads quoted names as written', async () => {
    assert.equal((await pathGaps(role('sp_quoted'))).length, 1);
    assert.deepEqual(await pathGaps(role('sp_quoted'), { searchPath: ['Mixed Case', 'public'] }), []);
  });

  it('finds nothing for the plain service login', async () => {
    assert.deepEqual(await pathGaps(ROLES.service), []);
  });
});

describe('findWallGaps: a materialized view over a global materialized view', () => {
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
    const gaps = await findWallGaps(db.connect(ROLES.service));
    assert.deepEqual(gaps.filter((g) => g.check === 'materialized_view_over_tenant_table').map((g) => g.object), ['note_mv', 'note_mv_2']);
  });
});
