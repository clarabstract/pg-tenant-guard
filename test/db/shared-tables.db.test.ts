import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { assertTenantWall, tenantTransaction, type SharedTable, type WallGap } from '../../src/index.ts';
import { createTestDatabase, clusterSql, ROLES, type TestDatabase } from '../support/cluster.ts';
import { wallGaps } from '../support/wall.ts';
import { NOTE_TABLE, sharedPolicies, TENANT_A, TENANT_B, USER_1 } from '../support/fixtures.ts';

const EDITOR = "string_to_array(current_setting('app.roles'), ',') && array['EDITOR']";

const GENRE: SharedTable = { name: 'genre', insert: ['EDITOR', 'ADMIN'], update: ['EDITOR', 'ADMIN'], delete: ['ADMIN'] };
const GENRE_TABLE = `
CREATE TABLE genre (code text PRIMARY KEY, label text);
${sharedPolicies('genre', { insert: "'ADMIN', 'EDITOR'", update: "'EDITOR', 'ADMIN'", delete: "'ADMIN'" })}`;

/** A shared table `name` that only an EDITOR may insert into, and its declaration. */
const editorOnly = (name: string): SharedTable => ({ name, insert: ['EDITOR'], update: [], delete: [] });

function describeGaps(gaps: WallGap[]): string {
  return gaps.map((g) => g.message).join('\n') || '(none)';
}
const objects = (gaps: WallGap[], check: string) => gaps.filter((g) => g.check === check).map((g) => g.object);
const detail = (gaps: WallGap[], check: string, object: string) => gaps.find((g) => g.check === check && g.object === object)?.detail;

describe('shared tables: what the policies the check asks for hold', () => {
  let db: TestDatabase;
  const as = (roles: string[], tenantId = TENANT_A) => ({ tenantId, userId: USER_1, roles });
  const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;

  before(async () => {
    db = await createTestDatabase('guard_shared_held');
    await db.migrate(`${NOTE_TABLE}${GENRE_TABLE}
CREATE TABLE suggestion (body text PRIMARY KEY);${sharedPolicies('suggestion', { insert: 'everyone' })}`);
    await tenantTransaction(db.connect(ROLES.service), as(['EDITOR']), (tx) => tx`insert into genre values ('jazz', 'Jazz')`);
  });
  after(async () => {
    await db.drop();
  });

  it('passes the check, with the roles in another order than the policies have them', async () => {
    const sharedTables: SharedTable[] = [GENRE, { schema: 'public', name: 'suggestion', insert: 'everyone', update: [], delete: [] }];
    assert.equal(await assertTenantWall(db.connect(ROLES.service), { sharedTables }), undefined);
  });

  it('lets every tenant read what one added', async () => {
    const rows = await tenantTransaction(db.connect(ROLES.service), as([], TENANT_B), (tx) => tx`select code from genre`);
    assert.deepEqual(rows.map((r) => r.code), ['jazz']);
  });

  it('refuses an insert, an upsert and a matching MERGE without the role, and changes nothing on update, delete and select for update', async () => {
    const sql = db.connect(ROLES.service);
    const none = as(['READER']);
    await assert.rejects(tenantTransaction(sql, none, (tx) => tx`insert into genre values ('folk', 'Folk')`), code('42501'));
    await assert.rejects(tenantTransaction(sql, none, (tx) => tx`insert into genre values ('jazz', 'x') on conflict (code) do update set label = 'x'`), code('42501'));
    await assert.rejects(
      tenantTransaction(sql, none, (tx) => tx`merge into genre g using (values ('jazz')) v(code) on g.code = v.code when matched then update set label = 'x'`),
      code('42501'),
    );
    const counts = await tenantTransaction(sql, none, async (tx) => [
      (await tx`update genre set label = 'x'`).count,
      (await tx`delete from genre`).count,
      (await tx`select 1 from genre for update`).count,
      (await tx`select 1 from genre for share`).count,
    ]);
    assert.deepEqual(counts, [0, 0, 0, 0]);
  });

  it('refuses an upsert or a MERGE that meets a row the caller may not change, when the caller may insert', async () => {
    await db.migrate(`CREATE TABLE tag (code text PRIMARY KEY, label text);${sharedPolicies('tag', { insert: 'everyone', update: "'EDITOR'", delete: "'EDITOR'" })}`);
    const sql = db.connect(ROLES.service);
    await tenantTransaction(sql, as([]), (tx) => tx`insert into tag values ('a', 'first')`);
    for (const text of [
      "insert into tag values ('a', 'x') on conflict (code) do update set label = 'x'",
      "merge into tag t using (values ('a')) v(code) on t.code = v.code when matched then update set label = 'x'",
      "merge into tag t using (values ('a')) v(code) on t.code = v.code when matched then delete",
    ]) {
      await assert.rejects(tenantTransaction(sql, as([]), (tx) => tx.unsafe(text)), code('42501'), text);
    }
    const locked = await tenantTransaction(sql, as([]), async (tx) => [
      (await tx`select 1 from tag for update`).count,
      (await tx`select 1 from tag for share`).count,
    ]);
    assert.deepEqual(locked, [0, 0]);
  });

  it('gives each role only its own commands, and holds the table owner too', async () => {
    for (const login of [ROLES.service, ROLES.owner]) {
      const sql = db.connect(login);
      const count = (roles: string[], text: string) => tenantTransaction(sql, as(roles), async (tx) => (await tx.unsafe(text)).count);
      assert.equal(await count(['EDITOR'], "update genre set label = 'Jazz'"), 1, login);
      assert.equal(await count(['EDITOR'], 'delete from genre'), 0, login);
      assert.equal(await count([], "update genre set label = 'x'"), 0, login);
    }
  });

  it("lets anyone add where insert is 'everyone', and nobody change or remove where the lists are empty", async () => {
    const sql = db.connect(ROLES.service);
    await tenantTransaction(sql, as([]), (tx) => tx`insert into suggestion values ('more jazz')`);
    const counts = await tenantTransaction(sql, as(['EDITOR', 'ADMIN']), async (tx) => [
      (await tx`update suggestion set body = 'x'`).count,
      (await tx`delete from suggestion`).count,
    ]);
    assert.deepEqual(counts, [0, 0]);
  });
});

describe('shared tables: gaps', () => {
  let db: TestDatabase;
  let gaps: WallGap[];
  const names = [
    's_no_rls', 's_no_force', 's_no_policies', 's_extra', 's_twice', 's_restrictive', 's_one_role', 's_all', 's_or_true', 's_typo', 's_wrong_roles',
    's_check_differs', 's_check_same', 's_partitioned', 's_partition', 's_parent', 's_child', 's_foreign', 's_self', 's_cascade_target', 's_viewed',
  ];
  const updatable = new Set(['s_check_differs', 's_check_same']);

  before(async () => {
    db = await createTestDatabase('guard_shared_gaps');
    const shared = (name: string, columns = 'code text PRIMARY KEY') => `CREATE TABLE ${name} (${columns});${sharedPolicies(name, { insert: "'EDITOR'" })}`;
    const bare = (name: string) => `
CREATE TABLE ${name} (code text PRIMARY KEY);
ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${name} FORCE ROW LEVEL SECURITY;`;
    await db.asSuperuser(`
CREATE EXTENSION postgres_fdw;
CREATE SERVER elsewhere FOREIGN DATA WRAPPER postgres_fdw;
GRANT USAGE ON FOREIGN SERVER elsewhere TO ${ROLES.owner};`);
    await db.migrate(`${NOTE_TABLE}${GENRE_TABLE}
${shared('s_no_rls')} ALTER TABLE s_no_rls DISABLE ROW LEVEL SECURITY;
${shared('s_no_force')} ALTER TABLE s_no_force NO FORCE ROW LEVEL SECURITY;
${bare('s_no_policies')}
${shared('s_extra')} CREATE POLICY sneaky ON s_extra FOR DELETE USING (true);
${shared('s_twice')} CREATE POLICY again ON s_twice FOR SELECT USING (true);
${bare('s_restrictive')}
CREATE POLICY r ON s_restrictive AS RESTRICTIVE FOR SELECT USING (true);
CREATE POLICY i ON s_restrictive FOR INSERT WITH CHECK (${EDITOR});
${bare('s_one_role')}
CREATE POLICY r ON s_one_role FOR SELECT TO ${ROLES.service} USING (true);
CREATE POLICY i ON s_one_role FOR INSERT WITH CHECK (${EDITOR});
${bare('s_all')}
CREATE POLICY r ON s_all USING (true) WITH CHECK (${EDITOR});
${bare('s_or_true')}
CREATE POLICY r ON s_or_true FOR SELECT USING (true);
CREATE POLICY i ON s_or_true FOR INSERT WITH CHECK (${EDITOR} OR true);
${bare('s_typo')}
CREATE POLICY r ON s_typo FOR SELECT USING (true);
CREATE POLICY i ON s_typo FOR INSERT WITH CHECK (string_to_array(current_setting('app.role'), ',') && array['EDITOR']);
CREATE TABLE s_wrong_roles (code text PRIMARY KEY);${sharedPolicies('s_wrong_roles', { insert: "'EDITOR', 'READER'" })}
${shared('s_check_differs')} CREATE POLICY u ON s_check_differs FOR UPDATE USING (${EDITOR}) WITH CHECK (true);
${shared('s_check_same')} CREATE POLICY u ON s_check_same FOR UPDATE USING (${EDITOR}) WITH CHECK (${EDITOR});
CREATE TABLE s_partitioned (code text PRIMARY KEY) PARTITION BY LIST (code);${sharedPolicies('s_partitioned', { insert: "'EDITOR'" })}
CREATE TABLE s_partition PARTITION OF s_partitioned DEFAULT;${sharedPolicies('s_partition', { insert: "'EDITOR'" })}
${shared('s_parent')}
CREATE TABLE s_child () INHERITS (s_parent);${sharedPolicies('s_child', { insert: "'EDITOR'" })}
CREATE FOREIGN TABLE s_foreign (code text) SERVER elsewhere;
${shared('s_self', 'code text PRIMARY KEY, parent text REFERENCES s_self ON DELETE SET NULL')}
${shared('s_cascade_target')}
${shared('s_viewed')}

CREATE TABLE p_no_action (code text REFERENCES s_cascade_target);
CREATE TABLE p_cascade (code text REFERENCES s_cascade_target ON DELETE CASCADE ON UPDATE CASCADE);
CREATE TABLE p_restrict (code text REFERENCES s_cascade_target ON UPDATE RESTRICT);
CREATE TABLE p_default (code text REFERENCES s_cascade_target ON DELETE SET DEFAULT);

CREATE VIEW v_shared AS SELECT * FROM s_viewed;
CREATE VIEW v_shared_invoker WITH (security_invoker) AS SELECT * FROM s_viewed;
CREATE VIEW v_shared_nested AS SELECT * FROM v_shared_invoker;
CREATE MATERIALIZED VIEW mv_shared AS SELECT * FROM s_viewed;

CREATE TABLE s_points_at_tenant (code text PRIMARY KEY, t uuid, n uuid, FOREIGN KEY (t, n) REFERENCES note (tenant_id, id));${sharedPolicies('s_points_at_tenant', { insert: "'EDITOR'" })}
CREATE TABLE t_declared (tenant_id uuid, code text PRIMARY KEY);
CREATE TABLE "s_\ufffd" (code text);
CREATE SCHEMA "Odd Schema";
CREATE TABLE "Odd Schema"."Odd.Table" (code text PRIMARY KEY);
CREATE VIEW not_a_table AS SELECT 1 AS one;`);
    gaps = await wallGaps(db.connect(ROLES.service), {
      sharedTables: [
        GENRE,
        ...names.map((name) => ({ ...editorOnly(name), update: updatable.has(name) ? ['EDITOR'] : [] })),
        editorOnly('s_points_at_tenant'),
        { ...editorOnly('Odd.Table'), schema: 'Odd Schema' },
        editorOnly('note'),
        editorOnly('t_declared'),
        editorOnly('s_\0'),
        editorOnly('s_\ud800'),
        editorOnly('not_there'),
        editorOnly('Genre'),
        editorOnly('not_a_table'),
        { ...editorOnly('pg_class'), schema: 'pg_catalog' },
        { ...editorOnly('genre'), schema: 'no such' },
      ],
    });
  });
  after(async () => {
    await db.drop();
  });

  it('reports nothing about the good shared tables, or a view with security_invoker', () => {
    const good = ['public.genre', 'public.s_check_same', 'public.s_viewed', 'public.s_cascade_target', 'public.v_shared_invoker'];
    assert.deepEqual(gaps.filter((g) => good.includes(g.object)), [], describeGaps(gaps));
  });

  it('finds row-level security off or not forced', () => {
    assert.deepEqual(objects(gaps, 'rls_not_enabled'), ['"Odd Schema"."Odd.Table"', 'public.s_foreign', 'public.s_no_rls', 'public.t_declared']);
    assert.deepEqual(objects(gaps, 'rls_not_forced'), ['"Odd Schema"."Odd.Table"', 'public.s_foreign', 'public.s_no_force', 'public.t_declared']);
  });

  it('finds policies that are not exactly those declared', () => {
    assert.deepEqual(
      objects(gaps, 'shared_table_policies_differ'),
      ['"Odd Schema"."Odd.Table"', ...['s_all', 's_check_differs', 's_extra', 's_foreign', 's_no_policies', 's_one_role', 's_or_true', 's_restrictive', 's_twice', 's_typo', 's_wrong_roles'].map((n) => `public.${n}`)],
      describeGaps(gaps),
    );
  });

  it('says which policies are missing and which should not be there', () => {
    const differ = (name: string) => detail(gaps, 'shared_table_policies_differ', `public.${name}`) ?? '';
    assert.match(differ('s_no_policies'), /^missing: for select using \(true\); missing: for insert with check \(.*array\['EDITOR'\]\)$/);
    assert.match(differ('s_extra'), /^should not be there: sneaky \(permissive, delete, to PUBLIC\): using true, with check none$/);
    assert.match(differ('s_twice'), /^should not be there: [^;]*$/);
    assert.match(differ('s_one_role'), new RegExp(`missing: for select.*should not be there: r \\(permissive, select, to ${ROLES.service}\\)`));
  });

  it('finds declared tables that are missing, not tables, or where a tenant table cannot be', () => {
    assert.deepEqual(objects(gaps, 'shared_table_missing'), ['"no such".genre', 'pg_catalog.pg_class', 'public."Genre"', 'public."s_\ufffd"', 'public."s_\ufffd"', 'public.not_a_table', 'public.not_there']);
  });

  it('finds a declared table that is a tenant table, and still checks it as one', async () => {
    assert.deepEqual(objects(gaps, 'shared_table_has_tenant'), ['public.note', 'public.t_declared']);
    assert.deepEqual(objects(gaps, 'no_restrictive_tenant_wall'), ['public.t_declared']);
    assert.deepEqual(objects(gaps, 'primary_key_without_tenant'), ['public.t_declared']);
    assert.ok(!gaps.some((g) => g.object === 'public.note' && g.check !== 'shared_table_has_tenant'), describeGaps(gaps));
  });

  it('finds tables a policy does not hold all the rows of', () => {
    assert.deepEqual(
      gaps.filter((g) => g.check === 'shared_table_not_ordinary').map((g) => [g.object, g.detail]),
      [
        ['public.s_child', 'an inheritance child'],
        ['public.s_foreign', 'a foreign table'],
        ['public.s_parent', 'an inheritance parent'],
        ['public.s_partition', 'a partition'],
        ['public.s_partitioned', 'partitioned'],
      ],
    );
  });

  it('finds foreign keys that act when a shared row goes or changes, a shared table\'s own included', () => {
    assert.deepEqual(
      gaps.filter((g) => g.check === 'foreign_key_acts_on_shared_change').map((g) => [g.object, g.detail]),
      [
        ['public.p_cascade.p_cascade_code_fkey', 'on delete cascade, on update cascade'],
        ['public.p_default.p_default_code_fkey', 'on delete set default'],
        ['public.p_restrict.p_restrict_code_fkey', 'on update restrict'],
        ['public.s_self.s_self_parent_fkey', 'on delete set null'],
      ],
    );
  });

  it('finds views over a shared table without security_invoker, but allows a materialized one', () => {
    assert.deepEqual(objects(gaps, 'view_without_security_invoker'), ['public.v_shared', 'public.v_shared_nested']);
    assert.deepEqual(objects(gaps, 'materialized_view_over_tenant_table'), []);
  });

  it('finds a shared table that references a tenant table', () => {
    assert.deepEqual(objects(gaps, 'global_table_references_tenant_table'), ['public.s_points_at_tenant.s_points_at_tenant_t_n_fkey']);
  });

  it('calls every one a table gap, and finds no login gap', () => {
    assert.deepEqual(gaps.filter((g) => g.kind !== 'table'), []);
  });

  it('reads the policies the same whatever settings an earlier client left on the connection', async () => {
    const odd = "it's a \\ role";
    await db.migrate(`CREATE TABLE s_odd_role (code text PRIMARY KEY);${sharedPolicies('s_odd_role', { insert: `'${odd.replaceAll("'", "''")}'` })}`);
    const one = db.connect(ROLES.service, { max: 1 });
    await one.unsafe('set standard_conforming_strings = off; set quote_all_identifiers = on; set search_path = nowhere');
    const found = await wallGaps(one, { sharedTables: [{ name: 's_odd_role', insert: [odd], update: [], delete: [] }] });
    assert.deepEqual(found.filter((g) => g.object.includes('s_odd_role') || g.object.includes('note')), [], describeGaps(found));
  });

  it('is not taken in by an operator or a function of the same name in another schema', async () => {
    await db.migrate(`
CREATE FUNCTION public.always(text[], text[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'select true';
CREATE OPERATOR public.&& (leftarg = text[], rightarg = text[], function = public.always);
CREATE TABLE s_lookalike (code text PRIMARY KEY);
ALTER TABLE s_lookalike ENABLE ROW LEVEL SECURITY;
ALTER TABLE s_lookalike FORCE ROW LEVEL SECURITY;
CREATE POLICY r ON s_lookalike FOR SELECT USING (true);
CREATE POLICY i ON s_lookalike FOR INSERT WITH CHECK (string_to_array(current_setting('app.roles'), ',') OPERATOR(public.&&) array['EDITOR']);`);
    const found = await wallGaps(db.connect(ROLES.service), { sharedTables: [editorOnly('s_lookalike')] });
    assert.ok(objects(found, 'shared_table_policies_differ').includes('public.s_lookalike'), describeGaps(found));
  });
});

describe('shared tables: what the login may write to', () => {
  let db: TestDatabase;
  let prefix: string;
  const role = (name: string) => `${prefix}_${name}`;
  const login = (name: string) => `CREATE ROLE ${role(name)} LOGIN PASSWORD '${role(name)}' NOSUPERUSER NOBYPASSRLS`;
  const loginGaps = async (name: string, sharedTables: SharedTable[] = [GENRE]) =>
    (await wallGaps(db.connect(name), { sharedTables })).filter((g) => g.kind === 'login').map((g) => [g.check, g.object, g.detail]);

  before(async () => {
    db = await createTestDatabase('guard_shared_logins');
    prefix = db.name;
    await clusterSql(`
CREATE ROLE ${role('writer')} NOLOGIN;
${login('in_writer')} NOINHERIT IN ROLE ${role('writer')};
${login('column')};
${login('viewer')};
${login('emptier')};
${login('table_owner')};
${login('writes_all')} IN ROLE pg_write_all_data;
${login('above_writes_all')} NOINHERIT IN ROLE ${role('writes_all')};`);
    await db.migrate(`${NOTE_TABLE}${GENRE_TABLE}
CREATE TABLE plain (code text PRIMARY KEY, label text);
CREATE VIEW plain_view AS SELECT * FROM plain;
CREATE VIEW plain_view_invoker WITH (security_invoker = true) AS SELECT * FROM plain;
GRANT INSERT, DELETE ON colour TO ${role('writer')};
GRANT INSERT ON colour TO ${role('in_writer')};
GRANT UPDATE (label), INSERT (code), REFERENCES (code) ON plain TO ${role('column')};
GRANT SELECT, INSERT, UPDATE ON plain_view, plain_view_invoker TO ${role('viewer')};
GRANT TRUNCATE ON genre, plain TO ${role('emptier')};`);
    await db.asSuperuser(`
CREATE TABLE owned (code text);
ALTER TABLE owned OWNER TO ${role('table_owner')};
CREATE TABLE owned_shared (code text);${sharedPolicies('owned_shared', { insert: "'EDITOR'" })}
ALTER TABLE owned_shared OWNER TO ${role('table_owner')};`);
  });
  after(async () => {
    await db.drop();
    await clusterSql(['above_writes_all', 'writes_all', 'table_owner', 'emptier', 'viewer', 'column', 'in_writer', 'writer'].map((n) => `DROP ROLE IF EXISTS ${role(n)};`).join('\n'));
  });

  it('refuses a shared table that is written to but not declared', async () => {
    const undeclared = await loginGaps(ROLES.service, []);
    assert.ok(undeclared.some(([check, object, d]) => check === 'login_can_write_undeclared_table' && object === 'public.genre'
      && d === `DELETE: ${ROLES.service}; INSERT: ${ROLES.service}; UPDATE: ${ROLES.service}`), JSON.stringify(undeclared));
  });

  it('finds rights held by the login and through a role it does not inherit from', async () => {
    assert.deepEqual(await loginGaps(role('in_writer')), [
      ['login_can_write_undeclared_table', 'public.colour', `DELETE: ${role('writer')}; INSERT: ${role('in_writer')},${role('writer')}`],
    ]);
  });

  it('finds rights on one column', async () => {
    assert.deepEqual(await loginGaps(role('column')), [['login_can_write_undeclared_table', 'public.plain', `INSERT: ${role('column')}; UPDATE: ${role('column')}`]]);
  });

  it("finds rights on a view that writes with its owner's rights, not on one with security_invoker", async () => {
    assert.deepEqual(await loginGaps(role('viewer')), [['login_can_write_undeclared_table', 'public.plain_view', `INSERT: ${role('viewer')}; UPDATE: ${role('viewer')}`]]);
  });

  it('finds TRUNCATE on a shared table and on an undeclared one', async () => {
    assert.deepEqual(await loginGaps(role('emptier')), [
      ['login_can_truncate_shared_table', 'public.genre', role('emptier')],
      ['login_can_write_undeclared_table', 'public.plain', `TRUNCATE: ${role('emptier')}`],
    ]);
  });

  it('finds a login that owns a shared table or an undeclared one', async () => {
    const owner = role('table_owner');
    assert.deepEqual(await loginGaps(owner, [GENRE, editorOnly('owned_shared')]), [
      ['login_can_truncate_shared_table', 'public.owned_shared', owner],
      ['login_can_write_undeclared_table', 'public.owned', `DELETE: ${owner}; INSERT: ${owner}; TRUNCATE: ${owner}; UPDATE: ${owner}`],
      ['login_owns_or_is_member_of_owner', 'public.owned_shared', owner],
    ]);
  });

  it('finds a login in pg_write_all_data, directly or through a role it does not inherit from', async () => {
    for (const name of ['writes_all', 'above_writes_all']) {
      assert.deepEqual(await loginGaps(role(name)), [['login_can_write_all_tables', 'pg_write_all_data', null]], name);
    }
  });

  it('finds a right granted to PUBLIC', async () => {
    await db.migrate('GRANT INSERT ON plain TO PUBLIC');
    assert.deepEqual(
      (await loginGaps(ROLES.service, [GENRE, editorOnly('owned_shared')])),
      [['login_can_write_undeclared_table', 'public.plain', 'INSERT: PUBLIC']],
    );
    await db.migrate('REVOKE INSERT ON plain FROM PUBLIC');
  });
});
