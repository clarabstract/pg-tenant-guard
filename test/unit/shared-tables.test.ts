import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from 'postgres';
import { assertTenantWall, InvalidSharedTableError, type TenantWallOptions } from '../../src/index.ts';
import { policyDifference, type CatalogPolicy, type CheckedSharedTable } from '../../src/shared-tables.ts';

const good = { name: 'genre', insert: ['EDITOR'], update: ['EDITOR'], delete: [] };

describe('assertTenantWall: shared tables that cannot be checked as given', () => {
  const invalid: [string, unknown, RegExp][] = [
    ['a list that is not one', { genre: good }, /sharedTables/],
    ['null for the list', null, /sharedTables/],
    ['an entry that is not an object', ['genre'], /sharedTables\[0\]/],
    ['no name', [{ ...good, name: undefined }], /name/],
    ['an empty name', [{ ...good, name: '' }], /name/],
    ['an empty schema', [{ ...good, schema: '' }], /genre.*schema/],
    ['a schema that is not a string', [{ ...good, schema: 3 }], /genre.*schema/],
    ['insert left out', [{ ...good, insert: undefined }], /genre.*insert/],
    ['update left out', [{ ...good, update: undefined }], /genre.*update/],
    ['delete left out', [{ ...good, delete: undefined }], /genre.*delete/],
    ['another word than everyone', [{ ...good, insert: 'anyone' }], /genre.*insert/],
    ['everyone for update', [{ ...good, update: 'everyone' }], /genre.*update/],
    ['everyone for delete', [{ ...good, delete: 'everyone' }], /genre.*delete/],
    ['triggers for update', [{ ...good, update: 'triggers' }], /genre.*update/],
    ['triggers for delete', [{ ...good, delete: 'triggers' }], /genre.*delete/],
    ['triggers for insert, with roles that may update', [{ ...good, insert: 'triggers' }], /genre.*update.*empty/],
    ['triggers for insert, with roles that may delete', [{ ...good, insert: 'triggers', update: [], delete: ['A'] }], /genre.*delete.*empty/],
    ['an empty role', [{ ...good, insert: [''] }], /genre.*insert/],
    ['a role that is not a string', [{ ...good, update: [7] }], /genre.*update/],
    ['a role with a comma', [{ ...good, delete: ['A,B'] }], /genre.*delete.*comma/],
    ['a role twice', [{ ...good, insert: ['A', 'B', 'A'] }], /genre.*insert.*twice/],
    ['a table twice', [good, good], /genre.*twice/],
    ['a table twice, once by its default schema', [good, { ...good, schema: 'public' }], /genre.*twice/],
  ];
  for (const [label, sharedTables, message] of invalid) {
    it(`refuses ${label}, sending nothing`, async () => {
      const sql = { begin: () => assert.fail('something was sent') } as unknown as Sql;
      await assert.rejects(assertTenantWall(sql, { sharedTables } as TenantWallOptions), (error: unknown) => {
        assert.ok(error instanceof InvalidSharedTableError && error instanceof Error);
        assert.equal(error.name, 'InvalidSharedTableError');
        assert.match(error.message, message);
        return true;
      });
    });
  }
});

describe('policyDifference', () => {
  const test = (...roles: string[]) =>
    `(string_to_array(current_setting('app.roles'::text), ','::text) && ARRAY[${roles.map((r) => `'${r.replaceAll("'", "''")}'::text`).join(', ')}])`;
  const policy = (over: Partial<CatalogPolicy>): CatalogPolicy => ({
    name: 'p', permissive: true, command: 'select', everyone: true, owner: false, to: ['PUBLIC'], using: null, check: null, ...over,
  });
  const read = policy({ name: 'read', using: 'true' });
  const table = (insert: readonly string[] | 'everyone'): CheckedSharedTable => ({ schema: 'public', name: 'genre', insert, update: [], delete: [] });
  const insert = (check: string) => [read, policy({ name: 'add', command: 'insert', check })];

  it('takes the roles in any order', () => {
    assert.equal(policyDifference(table(['A', 'B', 'C']), insert(test('C', 'A', 'B'))), null);
  });

  it('refuses a role more, a role less, and one listed twice', () => {
    for (const roles of [['A', 'B', 'C'], ['A'], ['A', 'A'], ['A', 'B', 'B']]) {
      assert.match(policyDifference(table(['A', 'B']), insert(test(...roles))) ?? '', /missing: for insert.*should not be there: add/, roles.join());
    }
  });

  it('reads role names with quotes, brackets and backslashes, and does not take one odd name for two roles', () => {
    const odd = ["it's", "'", 'a\\b', "x'::text, 'y", ']', 'new\nline'];
    assert.equal(policyDifference(table(odd), insert(test(...odd))), null);
    assert.notEqual(policyDifference(table(['x', 'y']), insert(test("x'::text, 'y"))), null);
    assert.notEqual(policyDifference(table(["x'::text, 'y"]), insert(test('x', 'y'))), null);
  });

  it('refuses anything beside the role test', () => {
    for (const check of [`(${test('A')} OR true)`, 'true', `(NOT ${test('A')})`, test('A').replace('&&', '@>'), test('A').replace('app.roles', 'app.role')]) {
      assert.notEqual(policyDifference(table(['A']), insert(check)), null, check);
    }
  });

  it('tells everyone apart from a role named everyone', () => {
    assert.equal(policyDifference(table('everyone'), insert('true')), null);
    assert.equal(policyDifference(table(['everyone']), insert(test('everyone'))), null);
    assert.notEqual(policyDifference(table(['everyone']), insert('true')), null);
    assert.notEqual(policyDifference(table('everyone'), insert(test('everyone'))), null);
  });
});
