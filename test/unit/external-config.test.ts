import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadExternalConfig, parseUrl, redactUrl, likePrefix, quoteIdent } from '../support/external.ts';

const ADMIN = 'postgres://owner_user:p%40ss%2Fword@ep-fake-123.example.test:5432/neondb?sslmode=require';
const APP = 'postgres://ignored:ignored@ep-fake-123-pooler.example.test/neondb?sslmode=require&channel_binding=require';

describe('external database test settings', () => {
  it('uses the embedded cluster when neither variable is set', () => {
    assert.equal(loadExternalConfig({}), undefined);
    assert.equal(loadExternalConfig({ GUARD_TEST_ADMIN_URL: '  ', GUARD_TEST_APP_URL: '' }), undefined);
  });

  it('needs both variables, and the error does not echo the URL', () => {
    assert.throws(() => loadExternalConfig({ GUARD_TEST_ADMIN_URL: ADMIN }), (e: Error) => /both/.test(e.message) && !e.message.includes('p%40ss'));
  });

  it('reads host, port, login, password and ssl from each URL', () => {
    const config = loadExternalConfig({ GUARD_TEST_ADMIN_URL: ADMIN, GUARD_TEST_APP_URL: APP })!;
    assert.deepEqual(config.admin, { host: 'ep-fake-123.example.test', port: 5432, user: 'owner_user', password: 'p@ss/word', database: 'neondb', ssl: 'require' });
    assert.equal(config.app.host, 'ep-fake-123-pooler.example.test');
    assert.equal(config.app.port, 5432);
  });

  it('maps sslmode', () => {
    const ssl = (q: string) => parseUrl(`postgres://u:p@h/d${q}`, 'X').ssl;
    assert.equal(ssl(''), false);
    assert.equal(ssl('?sslmode=disable'), false);
    assert.equal(ssl('?sslmode=require'), 'require');
    assert.equal(ssl('?sslmode=verify-full'), true);
  });

  it('rejects bad URLs without echoing them', () => {
    for (const bad of ['not a url with secret-password', 'mysql://u:secret-password@h/d', 'postgres://:secret-password@h/d']) {
      assert.throws(() => parseUrl(bad, 'GUARD_TEST_ADMIN_URL'), (e: Error) => e.message.startsWith('GUARD_TEST_ADMIN_URL') && !e.message.includes('secret-password'));
    }
  });

  it('redacts credentials and query', () => {
    const out = redactUrl(ADMIN);
    assert.ok(!out.includes('owner_user') && !out.includes('p%40ss') && !out.includes('sslmode'));
    assert.equal(redactUrl('garbage secret-password'), '(unparseable URL)');
  });

  it('quotes identifiers and escapes LIKE prefixes', () => {
    assert.equal(quoteIdent('a"b'), '"a""b"');
    assert.equal(likePrefix('gt1_'), 'gt1\\_%');
  });
});
