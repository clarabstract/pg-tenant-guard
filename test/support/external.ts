// Settings for running the database tests against an external Postgres
// (GUARD_TEST_ADMIN_URL + GUARD_TEST_APP_URL) instead of the embedded cluster.
// Pure functions only, so they can be checked without a database.
// Nothing here ever puts a URL, user or password into an error message.

export interface Endpoint {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  ssl: false | 'require' | true;
}

export interface ExternalConfig {
  /** Direct, privileged connection used for setup and for everything the tests do as the owner. */
  admin: Endpoint;
  /** Where the guarded runtime role connects; only its host, port and sslmode are used. */
  app: Endpoint;
}

export const ADMIN_VAR = 'GUARD_TEST_ADMIN_URL';
export const APP_VAR = 'GUARD_TEST_APP_URL';

function sslFrom(mode: string | null): Endpoint['ssl'] {
  switch (mode) {
    case null:
    case '':
    case 'disable':
      return false;
    case 'verify-ca':
    case 'verify-full':
      return true;
    default:
      return 'require';
  }
}

/** Parses a postgres:// URL. Throws an error that names only `label`, never the URL. */
export function parseUrl(raw: string, label: string): Endpoint {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${label} is not a valid URL (expected postgres://user:password@host:port/database)`);
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`${label} must start with postgres:// or postgresql://`);
  }
  if (url.hostname === '') throw new Error(`${label} has no host`);
  const user = decodeURIComponent(url.username);
  if (user === '') throw new Error(`${label} has no user`);
  return {
    host: url.hostname,
    port: url.port === '' ? 5432 : Number(url.port),
    user,
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.replace(/^\//, '')) || user,
    ssl: sslFrom(url.searchParams.get('sslmode')),
  };
}

/** The URL with its credentials replaced, for any log line that must mention it. */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username !== '') url.username = '***';
    if (url.password !== '') url.password = '***';
    url.search = '';
    return url.toString();
  } catch {
    return '(unparseable URL)';
  }
}

/** Undefined when neither variable is set (embedded mode). Both must be set otherwise. */
export function loadExternalConfig(env: Record<string, string | undefined>): ExternalConfig | undefined {
  const adminRaw = env[ADMIN_VAR]?.trim();
  const appRaw = env[APP_VAR]?.trim();
  if (!adminRaw && !appRaw) return undefined;
  if (!adminRaw || !appRaw) {
    throw new Error(`Set both ${ADMIN_VAR} and ${APP_VAR} to run against an external database, or neither to use the embedded one`);
  }
  return { admin: parseUrl(adminRaw, ADMIN_VAR), app: parseUrl(appRaw, APP_VAR) };
}

/** Quotes a Postgres identifier. */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** A LIKE pattern matching names that start with `prefix` literally. */
export function likePrefix(prefix: string): string {
  return `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}
