import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from 'postgres';
import { assertTenantWall, TenantWallError, type WallGap } from '../../src/index.ts';

/** A stand-in for postgres.js that answers the version query and records what else was sent. */
function fakeSql(versionNum: number, version: string, gapRows: unknown[] = []) {
  const sent: string[] = [];
  const modes: string[] = [];
  const answer = (text: string) => {
    sent.push(text);
    if (text.includes('server_version_num')) return Promise.resolve([{ num: versionNum, version, login: 'service_login' }]);
    if (text.includes('check_name')) return Promise.resolve(gapRows);
    return Promise.resolve([]);
  };
  const sql = {
    async begin(mode: string, fn: (tx: unknown) => Promise<unknown>) {
      modes.push(mode);
      const tx = (strings: TemplateStringsArray) => answer(strings.join('$'));
      tx.unsafe = (text: string) => answer(text);
      return fn(tx);
    },
  };
  return { sql: sql as unknown as Sql, sent, modes };
}

async function rejection(promise: Promise<void>): Promise<TenantWallError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof TenantWallError);
    return error;
  }
  throw new Error('expected a TenantWallError');
}

describe('assertTenantWall, without a database', () => {
  it('reports a server older than PostgreSQL 15 as the only gap, and checks nothing else on it', async () => {
    const { sql, sent } = fakeSql(140013, '14.13');
    const error = await rejection(assertTenantWall(sql));
    assert.deepEqual(error.gaps.map((g) => [g.check, g.kind, g.object, g.detail]), [['server_version_unsupported', 'table', '14.13', null]]);
    assert.equal(error.login, 'service_login');
    assert.match(error.message, /^The tenant wall has 1 gap, checked as login service_login:\n- 14\.13: /);
    assert.ok(!sent.some((t) => t.includes('check_name')), 'the main check is not run');
  });

  it('runs every check in one read-only transaction, pinning the search_path first, and resolves when there is no gap', async () => {
    const { sql, sent, modes } = fakeSql(150000, '15.0');
    await assertTenantWall(sql);
    assert.deepEqual(modes, ['read only']);
    assert.match(sent[0]!, /pg_catalog\.set_config\('search_path', 'pg_catalog, pg_temp', true\)/);
    assert.ok(sent.some((t) => t.includes('check_name')));
  });

  it('sorts the gaps by check and then object, as JavaScript sorts strings', async () => {
    const rows = [
      { check_name: 'rls_not_forced', object: 'public.b', detail: null },
      { check_name: 'rls_not_enabled', object: 'public.b', detail: null },
      { check_name: 'rls_not_enabled', object: 'public."Z"', detail: null },
      { check_name: 'rls_not_enabled', object: 'public.B', detail: null },
      { check_name: 'login_owns_or_is_member_of_owner', object: 'public.b', detail: 'table_owner' },
    ];
    const error = await rejection(assertTenantWall(fakeSql(180000, '18.0', rows).sql));
    assert.deepEqual(error.gaps.map((g) => `${g.check} ${g.object}`), [
      'login_owns_or_is_member_of_owner public.b',
      'rls_not_enabled public."Z"',
      'rls_not_enabled public.B',
      'rls_not_enabled public.b',
      'rls_not_forced public.b',
    ]);
    assert.equal(error.gaps[0]!.kind, 'login');
    assert.equal(error.gaps[1]!.kind, 'table');
    assert.match(error.gaps[0]!.message, /^public\.b: .+ \(table_owner\)$/);
    assert.match(error.gaps[1]!.message, /^public\."Z": [^()]+$/);
    assert.deepEqual(error.message.split('\n').slice(1), error.gaps.map((g) => `- ${g.message}`));
    assert.match(error.message, /^The tenant wall has 5 gaps, checked as login service_login:\n/);
  });
});

describe('TenantWallError', () => {
  const gap = (object: string): WallGap => ({ check: 'rls_not_enabled', kind: 'table', object, detail: null, message: `${object}: no row-level security` });

  it('makes its message from the login and the gaps, in their order', () => {
    const gaps = [gap('public.b'), gap('public.a')];
    const error = new TenantWallError('svc', gaps);
    assert.ok(error instanceof Error);
    assert.equal(error.name, 'TenantWallError');
    assert.equal(error.login, 'svc');
    assert.deepEqual(error.gaps, gaps);
    assert.equal(error.message, 'The tenant wall has 2 gaps, checked as login svc:\n- public.b: no row-level security\n- public.a: no row-level security');
  });

  it('says "1 gap" for one', () => {
    assert.equal(new TenantWallError('svc', [gap('public.a')]).message, 'The tenant wall has 1 gap, checked as login svc:\n- public.a: no row-level security');
  });
});
