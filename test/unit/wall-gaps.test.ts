import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from 'postgres';
import { findWallGaps, assertTenantWall, TenantWallError } from '../../src/index.ts';
import { parseSearchPath } from '../../src/wall-gaps.ts';

/** A stand-in for postgres.js that answers the version query with `version` and records what else was sent. */
function fakeSql(versionNum: number, version: string) {
  const sent: string[] = [];
  const answer = (text: string) => {
    sent.push(text);
    if (text.includes('server_version_num')) return Promise.resolve([{ num: versionNum, version }]);
    return Promise.resolve([]);
  };
  const sql = {
    async begin(_mode: string, fn: (tx: unknown) => Promise<unknown>) {
      const tx = (strings: TemplateStringsArray) => answer(strings.join('$'));
      tx.unsafe = (text: string) => answer(text);
      return fn(tx);
    },
  };
  return { sql: sql as unknown as Sql, sent };
}

describe('findWallGaps, without a database', () => {
  it('reports a server older than PostgreSQL 15 as a gap, and checks nothing else on it', async () => {
    const { sql, sent } = fakeSql(140013, '14.13');
    const gaps = await findWallGaps(sql);
    assert.deepEqual(gaps.map((g) => [g.check, g.object]), [['server_version_unsupported', '14.13']]);
    assert.match(gaps[0]!.message, /PostgreSQL 15 or later/);
    assert.ok(!sent.some((t) => t.includes('check_name')), 'the main check is not run');
    await assert.rejects(assertTenantWall(sql), TenantWallError);
  });

  it('runs the checks on PostgreSQL 15', async () => {
    const { sql, sent } = fakeSql(150000, '15.0');
    assert.deepEqual(await findWallGaps(sql), []);
    assert.ok(sent.some((t) => t.includes('check_name')));
  });
});

describe('parseSearchPath', () => {
  for (const [text, expected] of [
    ['"$user", public', ['$user', 'public']],
    ['App,  "My ""Schema""" ,x', ['app', 'My "Schema"', 'x']],
    ['', []],
    ['  public  ', ['public']],
    ['"a,b", c', ['a,b', 'c']],
  ] as const) {
    it(`reads ${JSON.stringify(text)} as Postgres does`, () => {
      assert.deepEqual(parseSearchPath(text), expected);
    });
  }
});
