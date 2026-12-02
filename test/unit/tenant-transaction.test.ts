import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from 'postgres';
import { tenantTransaction, InvalidTenantScopeError, TenantTransactionError, SETTINGS } from '../../src/index.ts';

const T = '0195d6f2-7c1a-7b3e-9a4f-1c2d3e4f5a6b';
const U = '0195d6f2-7c1a-7b3e-9a4f-aaaaaaaaaaaa';

/** A stand-in for postgres.js that records what would be sent. */
function fakeSql() {
  const calls: { mode: string; queries: { text: string; values: unknown[] }[] }[] = [];
  const sql = {
    async begin(mode: string, fn: (tx: unknown) => Promise<unknown>) {
      const call = { mode, queries: [] as { text: string; values: unknown[] }[] };
      calls.push(call);
      // Answers the scope queries as Postgres would: the settings as just set, the same
      // transaction throughout, no temporary objects.
      let state: Record<string, unknown> = {};
      const tx = (strings: TemplateStringsArray, ...values: unknown[]) => {
        call.queries.push({ text: strings.join('$'), values });
        return Promise.resolve([]);
      };
      tx.unsafe = (text: string, values: unknown[] = []) => {
        call.queries.push({ text, values });
        if (text.includes('set_config')) {
          state = {
            tenant_id: values[1], user_id: values[3], roles: values[5], search_path: values[6],
            session_tenant_id: null, session_user_id: null, session_roles: null,
            db_role: 'service', login: 'service', read_only: mode === 'read only' ? 'on' : 'off',
            xact_start: '1764633600.123456', temp_schema: false, temp_objects: 0, held_cursors: 0,
          };
        }
        return Promise.resolve([state]);
      };
      return fn(tx);
    },
  };
  return { sql: sql as unknown as Sql, calls };
}

describe('tenantTransaction, without a database', () => {
  it('sets all three settings, transaction-local, before the work runs', async () => {
    const { sql, calls } = fakeSql();
    let ranAfter = -1;
    await tenantTransaction(sql, { tenantId: T, userId: U, roles: ['CHAT', 'ADMIN'] }, async () => {
      ranAfter = calls[0]!.queries.length;
      return null;
    });
    assert.equal(calls.length, 1);
    const [setup] = calls[0]!.queries;
    assert.ok(setup);
    assert.equal(ranAfter, 1, 'the settings query is sent before the work');
    assert.deepEqual(setup.values, [SETTINGS.tenantId, T, SETTINGS.userId, U, SETTINGS.roles, 'CHAT,ADMIN', 'pg_catalog, "public", pg_temp']);
    assert.equal(setup.text.match(/set_config\(\$\d, \$\d, true\)/g)?.length, 3, 'every set_config is local to the transaction');
    assert.match(setup.text, /set_config\('search_path', \$7, true\)/);
  });

  it('pins the search_path to pg_catalog, then the schemas given, quoted, then pg_temp', async () => {
    const { sql, calls } = fakeSql();
    await tenantTransaction(sql, { tenantId: T, userId: U, roles: [] }, async () => null, { searchPath: ['app', 'We"ird'] });
    assert.equal(calls[0]!.queries[0]!.values[6], 'pg_catalog, "app", "We""ird", pg_temp');
  });

  it('reads only cheap session state to open and close: no lock table and no catalog scan when there is no temporary schema', async () => {
    const { sql, calls } = fakeSql();
    await tenantTransaction(sql, { tenantId: T, userId: U, roles: [] }, async () => null);
    const texts = calls[0]!.queries.map((q) => q.text);
    assert.equal(texts.length, 2, texts.join('\n---\n'));
    for (const text of texts) {
      assert.doesNotMatch(text, /pg_locks|pg_lock_status/);
      assert.doesNotMatch(text, /pg_class|pg_type|pg_proc|pg_default_acl/);
    }
  });

  it('counts temporary objects only when the session has a temporary schema', async () => {
    const { sql, calls } = fakeSql();
    await tenantTransaction(sql, { tenantId: T, userId: U, roles: [] }, async (tx) => {
      const [state] = (await (tx as unknown as { unsafe(t: string): Promise<Record<string, unknown>[]> }).unsafe('select')) ?? [];
      state!['temp_schema'] = true;
    });
    const counts = calls[0]!.queries.filter((q) => /pg_default_acl/.test(q.text));
    assert.equal(counts.length, 1, 'one catalog count, at the close');
  });

  for (const [label, searchPath] of [
    ['an empty schema name', ['']],
    ['pg_temp, which is always last', ['pg_temp', 'public']],
    ['pg_catalog, which is always searched first', ['PG_CATALOG']],
    ['a search path that is not a list', 'public'],
  ] as const) {
    it(`refuses ${label} in searchPath before sending anything`, async () => {
      const { sql, calls } = fakeSql();
      await assert.rejects(
        tenantTransaction(sql, { tenantId: T, userId: U, roles: [] }, async () => null, { searchPath: searchPath as never }),
        InvalidTenantScopeError,
      );
      assert.equal(calls.length, 0);
    });
  }

  it('refuses, and so rolls back, when the state read at the end is not the one set', async () => {
    const { sql } = fakeSql();
    await assert.rejects(
      tenantTransaction(sql, { tenantId: T, userId: U, roles: [] }, async (tx) => {
        // The fake answers every later query with this state, as if the work had started another transaction.
        const [state] = (await (tx as unknown as { unsafe(t: string): Promise<Record<string, unknown>[]> }).unsafe('select')) ?? [];
        state!['xact_start'] = '1764633600.123457';
      }),
      TenantTransactionError,
    );
  });

  it('opens a read-write transaction by default and a read-only one on request', async () => {
    const { sql, calls } = fakeSql();
    await tenantTransaction(sql, { tenantId: T, userId: U, roles: [] }, async () => null);
    await tenantTransaction(sql, { tenantId: T, userId: U, roles: [], readOnly: true }, async () => null);
    assert.deepEqual(calls.map((c) => c.mode), ['read write', 'read only']);
  });

  it('sends an empty roles setting when the caller has no roles, rather than leaving it unset', async () => {
    const { sql, calls } = fakeSql();
    await tenantTransaction(sql, { tenantId: T, userId: U, roles: [] }, async () => null);
    assert.equal(calls[0]!.queries[0]!.values[5], '');
  });

  it('lower-cases UUIDs given in upper case', async () => {
    const { sql, calls } = fakeSql();
    await tenantTransaction(sql, { tenantId: T.toUpperCase(), userId: U.toUpperCase(), roles: [] }, async () => null);
    assert.equal(calls[0]!.queries[0]!.values[1], T);
    assert.equal(calls[0]!.queries[0]!.values[3], U);
  });

  it('returns what the work returns', async () => {
    const { sql } = fakeSql();
    const out = await tenantTransaction(sql, { tenantId: T, userId: U, roles: [] }, async () => 42);
    assert.equal(out, 42);
  });

  const bad: [string, unknown][] = [
    ['a missing tenant', { userId: U, roles: [] }],
    ['an empty tenant', { tenantId: '', userId: U, roles: [] }],
    ['a tenant that is not a UUID', { tenantId: 'household-1', userId: U, roles: [] }],
    ['a tenant with SQL in it', { tenantId: `${T}' or true --`, userId: U, roles: [] }],
    ['a missing user', { tenantId: T, roles: [] }],
    ['a user that is not a UUID', { tenantId: T, userId: '42', roles: [] }],
    ['roles that are not a list', { tenantId: T, userId: U, roles: 'CHAT' }],
    ['a role with a comma', { tenantId: T, userId: U, roles: ['CHAT,ADMIN'] }],
    ['an empty role', { tenantId: T, userId: U, roles: [''] }],
    ['readOnly that is not a boolean', { tenantId: T, userId: U, roles: [], readOnly: 'yes' }],
  ];
  for (const [label, scope] of bad) {
    it(`refuses ${label} before sending anything`, async () => {
      const { sql, calls } = fakeSql();
      await assert.rejects(
        tenantTransaction(sql, scope as never, async () => null),
        InvalidTenantScopeError,
      );
      assert.equal(calls.length, 0);
    });
  }
});
