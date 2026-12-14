import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from 'postgres';
import { tenantTransaction, InvalidTenantScopeError, TenantTransactionError, SETTINGS, type TenantTransactionFailure } from '../../src/index.ts';

const T = '0195d6f2-7c1a-7b3e-9a4f-1c2d3e4f5a6b';
const U = '0195d6f2-7c1a-7b3e-9a4f-aaaaaaaaaaaa';

type Query = { text: string; values: unknown[] };

/**
 * A stand-in for postgres.js that records what would be sent. It answers the
 * closing check as Postgres would after well-behaved work (the settings as
 * set, the same transaction, nothing left behind), changed by `closing`.
 */
function fakeSql(closing: Record<string, unknown> = {}) {
  const calls: { mode: string; queries: Query[] }[] = [];
  const sql = {
    async begin(mode: string, fn: (tx: unknown) => Promise<unknown>) {
      const call = { mode, queries: [] as Query[] };
      calls.push(call);
      let state: Record<string, unknown> = {};
      const tx = (strings: TemplateStringsArray, ...values: unknown[]) => {
        call.queries.push({ text: strings.join('$'), values });
        return Promise.resolve([]);
      };
      tx.unsafe = (text: string, values: unknown[] = []) => {
        call.queries.push({ text, values });
        if (text.includes('set_config')) {
          state = { tenant_id: values[1], user_id: values[2], roles: values[3], xact_start: '1764633600.123456', temp_tables: 0, held_cursors: 0 };
          return Promise.resolve([{ xact_start: state['xact_start'] }]);
        }
        return Promise.resolve([{ ...state, ...closing }]);
      };
      return fn(tx);
    },
  };
  return { sql: sql as unknown as Sql, calls };
}

const SCOPE = { tenantId: T, userId: U, roles: [] };

describe('tenantTransaction, without a database', () => {
  it('names the three settings', () => {
    assert.deepEqual({ ...SETTINGS }, { tenantId: 'app.tenant_id', userId: 'app.user_id', roles: 'app.roles' });
  });

  it('sets the scope, the search_path and the role, all transaction-local, in one statement before the work runs', async () => {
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
    assert.deepEqual(setup.values, ['"public", pg_temp', T, U, 'CHAT,ADMIN']);
    for (const name of ['role', 'search_path', 'app.tenant_id', 'app.user_id', 'app.roles']) {
      assert.match(setup.text, new RegExp(`pg_catalog\\.set_config\\('${name.replace('.', '\\.')}', [^,]+, true\\)`), `${name} is set locally`);
    }
    assert.equal(setup.text.match(/set_config\(/g)?.length, 5);
    assert.match(setup.text, /set_config\('role', 'none', true\)/);
  });

  it('quotes each schema as an identifier, in order, and puts pg_temp last', async () => {
    const { sql, calls } = fakeSql();
    await tenantTransaction(sql, { ...SCOPE, schemas: ['App', 'odd "one"', 'a,b'] }, async () => null);
    assert.equal(calls[0]!.queries[0]!.values[0], '"App", "odd ""one""", "a,b", pg_temp');
  });

  it('opens a read-write transaction by default and a read-only one on request', async () => {
    const { sql, calls } = fakeSql();
    await tenantTransaction(sql, SCOPE, async () => null);
    await tenantTransaction(sql, { ...SCOPE, readOnly: false }, async () => null);
    await tenantTransaction(sql, { ...SCOPE, readOnly: true }, async () => null);
    assert.deepEqual(calls.map((c) => c.mode), ['read write', 'read write', 'read only']);
  });

  it('sends an empty roles setting when the caller has no roles, rather than leaving it unset', async () => {
    const { sql, calls } = fakeSql();
    await tenantTransaction(sql, SCOPE, async () => null);
    assert.equal(calls[0]!.queries[0]!.values[3], '');
  });

  it('lower-cases UUIDs given in upper case', async () => {
    const { sql, calls } = fakeSql();
    await tenantTransaction(sql, { tenantId: T.toUpperCase(), userId: U.toUpperCase(), roles: [] }, async () => null);
    assert.equal(calls[0]!.queries[0]!.values[1], T);
    assert.equal(calls[0]!.queries[0]!.values[2], U);
  });

  it('accepts a UUID of any version', async () => {
    const { sql } = fakeSql();
    await tenantTransaction(sql, { tenantId: 'ffffffff-ffff-ffff-ffff-ffffffffffff', userId: '00000000-0000-0000-0000-000000000000', roles: [] }, async () => null);
  });

  it('returns what the work returns', async () => {
    const { sql } = fakeSql();
    assert.equal(await tenantTransaction(sql, SCOPE, async () => 42), 42);
  });

  it("rejects with the work's own error, unchanged", async () => {
    const { sql } = fakeSql();
    const thrown = new Error('handler failed');
    await assert.rejects(tenantTransaction(sql, SCOPE, async () => { throw thrown; }), (error) => error === thrown);
  });

  const refusals: [string, Record<string, unknown>, TenantTransactionFailure][] = [
    ['another transaction', { xact_start: '1764633600.123457' }, 'transaction_ended'],
    ['another tenant', { tenant_id: U }, 'scope_changed'],
    ['another user', { user_id: T }, 'scope_changed'],
    ['other roles', { roles: 'ADMIN' }, 'scope_changed'],
    ['a setting that is gone', { roles: null }, 'scope_changed'],
    ['a temporary table', { temp_tables: 1 }, 'temporary_table_left'],
    ['a held cursor', { held_cursors: 2 }, 'held_cursor_left'],
    ['everything at once', { xact_start: 'x', tenant_id: '', temp_tables: 1, held_cursors: 1 }, 'transaction_ended'],
    ['a changed setting, a temporary table and a cursor', { tenant_id: '', temp_tables: 1, held_cursors: 1 }, 'scope_changed'],
    ['a temporary table and a cursor', { temp_tables: 1, held_cursors: 1 }, 'temporary_table_left'],
  ];
  for (const [label, closing, reason] of refusals) {
    it(`refuses with ${reason} when the closing check finds ${label}`, async () => {
      const { sql } = fakeSql(closing);
      await assert.rejects(tenantTransaction(sql, SCOPE, async () => 1), (error: unknown) => {
        assert.ok(error instanceof TenantTransactionError);
        assert.equal(error.reason, reason);
        return true;
      });
    });
  }

  const bad: [string, unknown, RegExp][] = [
    ['no scope', null, /scope/],
    ['a missing tenant', { userId: U, roles: [] }, /tenantId/],
    ['an empty tenant', { tenantId: '', userId: U, roles: [] }, /tenantId/],
    ['a tenant that is not a UUID', { tenantId: 'household-1', userId: U, roles: [] }, /tenantId/],
    ['a tenant UUID without hyphens', { tenantId: T.replaceAll('-', ''), userId: U, roles: [] }, /tenantId/],
    ['a tenant UUID in braces', { tenantId: `{${T}}`, userId: U, roles: [] }, /tenantId/],
    ['a tenant with SQL in it', { tenantId: `${T}' or true --`, userId: U, roles: [] }, /tenantId/],
    ['a tenant followed by a newline', { tenantId: `${T}\n`, userId: U, roles: [] }, /tenantId/],
    ['a missing user', { tenantId: T, roles: [] }, /userId/],
    ['a user that is not a UUID', { tenantId: T, userId: '42', roles: [] }, /userId/],
    ['missing roles', { tenantId: T, userId: U }, /roles/],
    ['roles that are not a list', { tenantId: T, userId: U, roles: 'CHAT' }, /roles/],
    ['a role with a comma', { tenantId: T, userId: U, roles: ['CHAT,ADMIN'] }, /roles/],
    ['an empty role', { tenantId: T, userId: U, roles: [''] }, /roles/],
    ['a role that is not a string', { tenantId: T, userId: U, roles: [7] }, /roles/],
    ['readOnly that is not a boolean', { tenantId: T, userId: U, roles: [], readOnly: 'yes' }, /readOnly/],
    ['schemas that are not a list', { tenantId: T, userId: U, roles: [], schemas: 'public' }, /schemas/],
    ['an empty schema list', { tenantId: T, userId: U, roles: [], schemas: [] }, /schemas/],
    ['an empty schema name', { tenantId: T, userId: U, roles: [], schemas: ['public', ''] }, /schemas/],
    ['a schema that is not a string', { tenantId: T, userId: U, roles: [], schemas: [null] }, /schemas/],
    ['a schema starting with pg_', { tenantId: T, userId: U, roles: [], schemas: ['public', 'pg_temp'] }, /schemas/],
    ['the catalog schema', { tenantId: T, userId: U, roles: [], schemas: ['pg_catalog'] }, /schemas/],
  ];
  for (const [label, scope, field] of bad) {
    it(`refuses ${label} before sending anything, naming the field`, async () => {
      const { sql, calls } = fakeSql();
      await assert.rejects(tenantTransaction(sql, scope as never, async () => null), (error: unknown) => {
        assert.ok(error instanceof InvalidTenantScopeError);
        assert.match(error.message, field);
        return true;
      });
      assert.equal(calls.length, 0);
    });
  }
});

describe('the transaction errors', () => {
  it('InvalidTenantScopeError carries its message and name', () => {
    const error = new InvalidTenantScopeError('tenantId must be a UUID');
    assert.ok(error instanceof Error);
    assert.equal(error.name, 'InvalidTenantScopeError');
    assert.equal(error.message, 'tenantId must be a UUID');
  });

  it('TenantTransactionError carries its reason, and a default sentence naming it', () => {
    for (const reason of ['transaction_ended', 'scope_changed', 'temporary_table_left', 'held_cursor_left'] as const) {
      const error = new TenantTransactionError(reason);
      assert.ok(error instanceof Error);
      assert.equal(error.name, 'TenantTransactionError');
      assert.equal(error.reason, reason);
      assert.ok(error.message.includes(reason));
    }
    assert.match(new TenantTransactionError('transaction_ended').message, /not undone/);
    assert.match(new TenantTransactionError('scope_changed').message, /rolled back/);
    assert.equal(new TenantTransactionError('scope_changed', 'as given').message, 'as given');
  });
});
