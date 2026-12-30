// One embedded-postgres cluster per test run, a database per test file.
// The cluster is started by global-setup.ts; test files only read its port.
// Data dirs and TEMP stay inside the package (.data, .tmp).
import path from 'node:path';
import fs from 'node:fs/promises';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import postgres from 'postgres';
import { loadExternalConfig, quoteIdent, likePrefix, type Endpoint, type ExternalConfig } from './external.ts';

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATA_ROOT = path.join(PACKAGE_ROOT, '.data');
const TEMP_DIR = path.join(PACKAGE_ROOT, '.tmp');
const INFO_FILE = path.join(DATA_ROOT, 'cluster.json');
const ENV_KEY = 'PG_TEST_CLUSTER';

/**
 * External mode (GUARD_TEST_ADMIN_URL and GUARD_TEST_APP_URL set): see the README.
 * The admin login stands in for the superuser, and the owner and service logins get
 * a run-unique prefix and random passwords, because the target may be a shared project.
 */
const EXTERNAL = loadExternalConfig(process.env);
const EXTERNAL_FILE = path.join(DATA_ROOT, 'external-run.json');
const EXTERNAL_ENV_KEY = 'GUARD_TEST_RUN';

interface ExternalRun {
  /** Every database and role this run creates starts with this. */
  prefix: string;
  passwords: { owner: string; service: string };
}

function runRoles(run: ExternalRun, admin: Endpoint) {
  return { superuser: admin.user, owner: `${run.prefix}_owner`, service: `${run.prefix}_service` };
}

function loadExternalRun(): ExternalRun | undefined {
  const text = process.env[EXTERNAL_ENV_KEY] ?? (() => {
    try {
      return readFileSync(EXTERNAL_FILE, 'utf8');
    } catch {
      return undefined;
    }
  })();
  return text ? (JSON.parse(text) as ExternalRun) : undefined;
}

let externalRun = EXTERNAL ? loadExternalRun() : undefined;

/** Logins every test database can use. In embedded mode each one's password is its name. */
export const ROLES: { superuser: string; owner: string; service: string } =
  EXTERNAL && externalRun
    ? runRoles(externalRun, EXTERNAL.admin)
    : { superuser: 'postgres', owner: 'table_owner', service: 'service_login' };

const ROLES_SQL = `
CREATE ROLE ${ROLES.owner} LOGIN PASSWORD '${ROLES.owner}' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE ${ROLES.service} LOGIN PASSWORD '${ROLES.service}' NOSUPERUSER NOBYPASSRLS;
`;

interface ClusterInfo {
  port: number;
  dataDir: string;
}

let running: { pg: { process: { pid?: number } | undefined }; info: ClusterInfo; pgCtl: string } | undefined;

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

function run(cmd: string, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (code) => resolve({ code, out }));
  });
}

async function pgCtlPath(): Promise<string> {
  const bin = (await import('@embedded-postgres/windows-x64')) as { pg_ctl: string };
  return bin.pg_ctl;
}

/** Stops clusters a crashed earlier run left behind, then removes their data dirs. */
async function cleanEarlierRuns(pgCtl: string): Promise<void> {
  const entries = await fs.readdir(DATA_ROOT, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('run-')) continue;
    const dir = path.join(DATA_ROOT, entry.name);
    const pidFile = await fs.stat(path.join(dir, 'postmaster.pid')).then(() => true, () => false);
    if (pidFile) await run(pgCtl, ['stop', '-D', dir, '-m', 'immediate', '-w', '-t', '30']);
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

export async function startCluster(): Promise<ClusterInfo | undefined> {
  if (EXTERNAL) {
    await startExternal(EXTERNAL);
    return undefined;
  }
  await fs.mkdir(DATA_ROOT, { recursive: true });
  await fs.mkdir(TEMP_DIR, { recursive: true });
  // embedded-postgres writes a password file to os.tmpdir() during initdb.
  process.env.TEMP = TEMP_DIR;
  process.env.TMP = TEMP_DIR;
  const pgCtl = await pgCtlPath();
  await cleanEarlierRuns(pgCtl);

  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const port = await freePort();
  const dataDir = path.join(DATA_ROOT, `run-${Date.now()}`);
  const logs: string[] = [];
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    port,
    user: ROLES.superuser,
    password: ROLES.superuser,
    authMethod: 'scram-sha-256',
    persistent: true,
    initdbFlags: ['--encoding=UTF8', '--no-sync'],
    postgresFlags: [
      '-c', 'listen_addresses=127.0.0.1',
      '-c', 'fsync=off',
      '-c', 'synchronous_commit=off',
      '-c', 'full_page_writes=off',
      '-c', 'max_connections=300',
    ],
    onLog: (m: unknown) => logs.push(String(m)),
    onError: (m: unknown) => logs.push(`[error] ${String(m)}`),
  });
  try {
    await pg.initialise();
    await pg.start();
  } catch (error) {
    console.error(logs.join('\n'));
    throw error;
  }
  const info = { port, dataDir };
  const su = postgres({ host: '127.0.0.1', port, user: ROLES.superuser, password: ROLES.superuser, database: 'postgres', max: 1, onnotice: () => {} });
  try {
    await su.unsafe(ROLES_SQL);
  } finally {
    await su.end();
  }
  running = { pg: pg as never, info, pgCtl };
  await fs.writeFile(INFO_FILE, JSON.stringify(info));
  process.env[ENV_KEY] = JSON.stringify(info);
  return info;
}

/**
 * Stops the cluster with the bundled pg_ctl (embedded-postgres' own stop() is taskkill /f).
 * Nothing about that cluster is awaited: with `--test-force-exit` Node doesn't
 * wait for a teardown, and whatever is still to come after an `await` never
 * happens. So don't use that option in external mode, whose clean-up does wait.
 */
export async function stopCluster(): Promise<void> {
  if (EXTERNAL) return stopExternal(EXTERNAL);
  if (!running) return;
  const { pg, info, pgCtl } = running;
  running = undefined;
  const result = spawnSync(pgCtl, ['stop', '-D', info.dataDir, '-m', 'fast', '-w', '-t', '30'], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) {
    console.error(`pg_ctl stop failed (${result.status}): ${result.error ?? result.stdout + result.stderr}`);
    const pid = pg.process?.pid;
    if (pid !== undefined) spawnSync('taskkill', ['/pid', String(pid), '/f', '/t'], { windowsHide: true });
  }
  // It would run taskkill on this process ID as Node exits, and another program may have the ID by then.
  pg.process = undefined;
  rmSync(info.dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  rmSync(INFO_FILE, { force: true });
}

function adminSql(config: ExternalConfig, database = config.admin.database): postgres.Sql {
  return postgres({ ...connectionOptions(config.admin, database), max: 1, onnotice: () => {} });
}

function connectionOptions(e: Endpoint, database: string) {
  return { host: e.host, port: e.port, user: e.user, password: e.password, database, ssl: e.ssl } as const;
}

async function startExternal(config: ExternalConfig): Promise<void> {
  const prefix = `gt${randomBytes(4).toString('hex')}`;
  const run: ExternalRun = {
    prefix,
    passwords: { owner: randomBytes(18).toString('hex'), service: randomBytes(18).toString('hex') },
  };
  const roles = runRoles(run, config.admin);
  Object.assign(ROLES, roles);
  externalRun = run;
  await fs.mkdir(DATA_ROOT, { recursive: true });
  await fs.writeFile(EXTERNAL_FILE, JSON.stringify(run));
  process.env[EXTERNAL_ENV_KEY] = JSON.stringify(run);
  console.log(`External database mode: admin ${config.admin.host}:${config.admin.port}, app ${config.app.host}:${config.app.port}, objects prefixed ${prefix}_`);
  if (config.app.host === config.admin.host && config.app.port === config.admin.port) {
    console.log('Note: the app URL is the same host and port as the admin URL, so this run does not go through a pooler.');
  }
  const admin = adminSql(config);
  try {
    await admin.unsafe(`
CREATE ROLE ${quoteIdent(roles.owner)} LOGIN PASSWORD '${run.passwords.owner}' NOSUPERUSER NOBYPASSRLS;
CREATE ROLE ${quoteIdent(roles.service)} LOGIN PASSWORD '${run.passwords.service}' NOSUPERUSER NOBYPASSRLS;`);
    // The admin acts as the table owner where the tests do that as the superuser (truncate, seed rows),
    // and CREATE DATABASE ... OWNER needs it. PostgreSQL 16 makes the grant explicit about inheriting.
    const grant = `GRANT ${quoteIdent(roles.owner)} TO ${quoteIdent(roles.superuser)}`;
    try {
      await admin.unsafe(`${grant} WITH INHERIT TRUE, SET TRUE`);
    } catch (error) {
      if ((error as { code?: string }).code !== '42601') throw error;
      await admin.unsafe(grant);
    }
  } catch (error) {
    await admin.end({ timeout: 2 }).catch(() => {});
    await stopExternal(config).catch(() => {});
    throw error;
  }
  await admin.end();
}

/** Drops only the databases and roles whose names start with this run's random prefix. */
async function stopExternal(config: ExternalConfig): Promise<void> {
  const run = externalRun;
  if (!run) return;
  const pattern = likePrefix(`${run.prefix}_`);
  const admin = adminSql(config);
  try {
    const dbs = await admin<{ datname: string }[]>`select datname from pg_database where datname like ${pattern}`;
    for (const { datname } of dbs) {
      if (datname.startsWith(`${run.prefix}_`)) await admin.unsafe(`drop database if exists ${quoteIdent(datname)} with (force)`);
    }
    const roles = await admin<{ rolname: string }[]>`select rolname from pg_roles where rolname like ${pattern}`;
    for (const { rolname } of roles) {
      if (rolname.startsWith(`${run.prefix}_`)) await admin.unsafe(`drop role if exists ${quoteIdent(rolname)}`);
    }
  } catch (error) {
    console.error(`External cleanup failed (${(error as { code?: string }).code ?? 'error'}); remove leftover databases and roles named ${run.prefix}_* by hand`);
  } finally {
    await admin.end({ timeout: 2 }).catch(() => {});
    await fs.rm(EXTERNAL_FILE, { force: true });
    externalRun = undefined;
  }
}

/** Connection options for `role` in `database`; the service login goes through the app (pooled) endpoint. */
async function target(): Promise<(role: string, database: string) => ReturnType<typeof connectionOptions>> {
  if (EXTERNAL) {
    const run = externalRun;
    if (!run) throw new Error('No external test run: run the database tests through `npm test`, which sets one up');
    return (role, database) => {
      if (role === ROLES.superuser) return connectionOptions(EXTERNAL.admin, database);
      const password = role === ROLES.owner ? run.passwords.owner : role === ROLES.service ? run.passwords.service : role;
      const endpoint = role === ROLES.service ? EXTERNAL.app : EXTERNAL.admin;
      return connectionOptions({ ...endpoint, user: role, password }, database);
    };
  }
  const { port } = await clusterInfo();
  return (role, database) => ({ host: '127.0.0.1', port, user: role, password: role, database, ssl: false });
}

async function clusterInfo(): Promise<ClusterInfo> {
  const fromEnv = process.env[ENV_KEY];
  if (fromEnv) return JSON.parse(fromEnv) as ClusterInfo;
  const fromFile = await fs.readFile(INFO_FILE, 'utf8').catch(() => undefined);
  if (fromFile) return JSON.parse(fromFile) as ClusterInfo;
  throw new Error('No test cluster: run the database tests through `npm test`, which starts one');
}

export interface TestDatabase {
  name: string;
  port: number;
  /** A postgres.js pool logged in as `role` (password = role name). */
  connect(role: string, options?: postgres.Options<Record<string, postgres.PostgresType>>): postgres.Sql;
  /** Runs SQL as the superuser in this database. */
  asSuperuser(text: string): Promise<void>;
  /** Runs SQL as the table owner in this database, as a migration would. */
  migrate(text: string): Promise<void>;
  /** A postgres:// URL for `role`. */
  url(role: string): string;
  drop(): Promise<void>;
}

/** Runs SQL as the superuser (the admin login, in external mode) outside any test database, for roles and other cluster-wide objects. */
export async function clusterSql(text: string): Promise<void> {
  const options = (await target())(ROLES.superuser, EXTERNAL ? EXTERNAL.admin.database : 'postgres');
  const s = postgres({ ...options, max: 1, onnotice: () => {} });
  try {
    await s.unsafe(text);
  } finally {
    await s.end();
  }
}

let counter = 0;

/** Creates a fresh database owned by the table owner. Call `drop()` when the file is done. */
export async function createTestDatabase(label: string): Promise<TestDatabase> {
  const options = await target();
  const base = EXTERNAL && externalRun ? `${externalRun.prefix}_${label}_${++counter}` : `${label}_${process.pid}_${++counter}`;
  const name = base.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  const port = options(ROLES.superuser, 'postgres').port;
  const open = (role: string, database: string, extra: postgres.Options<Record<string, postgres.PostgresType>> = {}) =>
    postgres({ ...options(role, database), max: 1, onnotice: () => {}, ...extra });
  const su = (database: string) => open(ROLES.superuser, database);
  const adminDb = EXTERNAL ? EXTERNAL.admin.database : 'postgres';
  const admin = su(adminDb);
  try {
    await admin.unsafe(`create database ${name} owner ${ROLES.owner}`);
    // PUBLIC may create temporary tables by default, which the wall check refuses.
    await admin.unsafe(`revoke temporary on database ${name} from public`);
  } finally {
    await admin.end();
  }
  const pools: postgres.Sql[] = [];
  const db: TestDatabase = {
    name,
    port,
    connect(role, extra = {}) {
      const sql = open(role, name, { max: 4, ...extra });
      pools.push(sql);
      return sql;
    },
    async asSuperuser(text) {
      const s = su(name);
      try {
        await s.unsafe(text);
      } finally {
        await s.end();
      }
    },
    async migrate(text) {
      const s = open(ROLES.owner, name);
      try {
        await s.unsafe(text);
      } finally {
        await s.end();
      }
    },
    url(role) {
      const o = options(role, name);
      const query = o.ssl === false ? '' : `?sslmode=${o.ssl === true ? 'verify-full' : 'require'}`;
      return `postgres://${encodeURIComponent(role)}:${encodeURIComponent(o.password)}@${o.host}:${o.port}/${name}${query}`;
    },
    async drop() {
      await Promise.all(pools.map((p) => p.end({ timeout: 2 }).catch(() => {})));
      // In external mode never drop a database this run did not create.
      if (EXTERNAL && !(externalRun && name.startsWith(`${externalRun.prefix}_`))) throw new Error('refusing to drop a database this run did not create');
      const s = su(adminDb);
      try {
        await s.unsafe(`drop database if exists ${name} with (force)`);
      } finally {
        await s.end();
      }
    },
  };
  return db;
}
