// A throwaway database prepared by scripts/setup.ts, plus the real server and worker connected with
// the least-privilege roles. TEST_DATABASE_URL names a Postgres superuser on a disposable server.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';

const run = promisify(execFile);
const root = resolve(import.meta.dirname, '../..');
export const adminUrl = process.env.TEST_DATABASE_URL;
export const skip = adminUrl ? false : 'set TEST_DATABASE_URL to a disposable Postgres';
export const JOINING_PASSWORD = 'test-joining-password';

const DAY = 86_400_000;
const passwords = { API_DB_PASSWORD: "test-api '$\\ password", WORKER_DB_PASSWORD: 'test-worker' };

async function freePort() {
  const server = createServer().listen(0);
  await new Promise((done) => server.once('listening', done));
  const { port } = server.address() as { port: number };
  server.close();
  return port;
}

export async function startStack(settings: Record<string, string> = {}) {
  const database =
    settings.APP_ENV === 'sandbox' ? 'bigtrout_dev' : `test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${database}`);

  const url = (role?: string, password?: string) => {
    const target = new URL(adminUrl!);
    target.pathname = '/' + database;
    if (role) {
      target.username = role;
      target.password = encodeURIComponent(password!);
    }
    return target.href;
  };
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    PATH: process.env.PATH,
    PORT: String(port),
    APP_ORIGIN: origin,
    REGISTRATION_PASSWORD: JOINING_PASSWORD,
    RATE_LIMIT_SECRET: randomBytes(32).toString('hex'),
    COMPETITION_START: new Date(Date.now() - 30 * DAY).toISOString(),
    COMPETITION_END: new Date(Date.now() + 30 * DAY).toISOString(),
    ...settings,
  };
  const node = (script: string, extra: Record<string, string>, args: string[] = []) =>
    run(process.execPath, [script, ...args], { cwd: root, env: { ...env, ...extra } });
  const setup = () => node('scripts/setup.ts', { ...passwords, DATABASE_URL: url() });
  // An open connection would keep a failed run alive for ever.
  await setup().catch(async (error) => {
    await admin.end();
    throw error;
  });

  const db = new pg.Pool({ connectionString: url(), max: 4 });
  const api = spawn(process.execPath, ['server/index.ts'], {
    cwd: root,
    env: { ...env, DATABASE_URL: url('trout_api', passwords.API_DB_PASSWORD) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '',
    logs = '';
  api.stdout.on('data', (chunk) => (logs += chunk));
  api.stderr.on('data', (chunk) => (errors += chunk));
  for (let attempt = 0; ; attempt++) {
    try {
      if ((await fetch(origin + '/api/health')).ok) break;
    } catch {}
    if (attempt > 100 || api.exitCode !== null) {
      api.kill();
      await db.end();
      await admin.end();
      throw new Error('Server did not start: ' + errors);
    }
    await new Promise((done) => setTimeout(done, 100));
  }

  const workerEnv = { DATABASE_URL: url('trout_worker', passwords.WORKER_DB_PASSWORD) };
  return {
    origin,
    db,
    setup,
    logs: () => logs + errors,
    worker: (extra: Record<string, string> = {}) =>
      node('server/worker.ts', { ...workerEnv, ...extra }, ['--once']),
    /** The worker as it runs in production, until stopped. */
    startWorker(extra: Record<string, string> = {}) {
      const child = spawn(process.execPath, ['server/worker.ts'], {
        cwd: root,
        env: { ...env, ...workerEnv, ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk) => (output += chunk));
      return {
        output: () => output,
        async stop() {
          if (child.exitCode !== null) return;
          child.kill();
          await new Promise((done) => child.once('exit', done));
        },
      };
    },
    demo: () => node('scripts/demo.ts', { DATABASE_URL: url() }),
    admin: (...args: string[]) => node('scripts/admin.ts', { DATABASE_URL: url() }, args),
    async stop() {
      if (api.exitCode === null) {
        api.kill();
        await new Promise((done) => api.once('exit', done));
      }
      // The pool ends before its connections are closed, and dropping the database cuts those off.
      db.on('error', () => {});
      await db.end();
      await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);
      await admin.end();
    },
  };
}
export type Stack = Awaited<ReturnType<typeof startStack>>;

/** One browser: keeps its cookies and sends the site's own origin. */
export class Client {
  cookies = new Map<string, string>();
  setCookies: string[] = [];
  origin: string;
  constructor(origin: string) {
    this.origin = origin;
  }

  async call(path: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await fetch(`${this.origin}/api/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Origin: this.origin,
        Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    this.setCookies = response.headers.getSetCookie();
    for (const cookie of this.setCookies) {
      const [name, value] = cookie.split(';')[0].split('=');
      this.cookies.set(name, value);
    }
    const text = await response.text();
    return {
      status: response.status,
      data: text ? JSON.parse(text) : null,
      headers: response.headers,
    };
  }

  async registration(name: string, password = 'aaaaaa') {
    const rules = (await this.call('rules')).data;
    return {
      name,
      registrationPassword: JOINING_PASSWORD,
      password,
      confirmPassword: password,
      acceptedRules: true,
      rulesVersion: rules.version as string,
      confirmedFunding: true,
      confirmedStake: (await this.call('config')).data.stake as string,
    };
  }

  async register(name: string, password?: string) {
    const result = await this.call('register', await this.registration(name, password));
    if (result.status !== 200) throw new Error(JSON.stringify(result.data));
    return (await this.call('pond')).data.me.id as string;
  }
}
