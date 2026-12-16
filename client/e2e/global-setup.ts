import { spawn, type ChildProcess } from 'node:child_process';
import { writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { randomBytes } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const clientDir = join(here, '..');
const serverDir = join(clientDir, '..', 'server');
const stateFile = join(here, '.e2e-state.json');
const fixtureFile = join(here, 'fixtures.json');

const API_PORT = 4100;
const APP_PORT = 5174;
const API = `http://localhost:${API_PORT}/api/v1`;
const APP = `http://localhost:${APP_PORT}`;

interface ApiResult {
  ok: boolean;
  status: number;
  body: any;
}

async function api(method: string, path: string, body?: unknown, token?: string): Promise<ApiResult> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* non-JSON */
  }
  return { ok: res.ok, status: res.status, body: parsed };
}

async function waitFor(url: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for ${url}: ${String(lastErr)}`);
}

function spawnLogged(name: string, cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(cmd, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
  });
  child.stdout?.on('data', (d) => process.stdout.write(`[e2e:${name}] ${d}`));
  child.stderr?.on('data', (d) => process.stderr.write(`[e2e:${name}] ${d}`));
  return child;
}

function resolveCachedMongoBinary(): { version?: string } | undefined {
  if (process.env.MONGOMS_VERSION || process.env.MONGOMS_SYSTEM_BINARY) {
    return undefined;
  }
  const cacheDir = process.env.MONGOMS_DOWNLOAD_DIR || join(homedir(), '.cache', 'mongodb-binaries');
  if (!existsSync(cacheDir)) return undefined;
  const files = readdirSync(cacheDir);
  if (files.some((f) => /^mongod-.*-7\.0\.24(\.exe)?$/.test(f))) {
    return undefined;
  }
  const versions = files
    .map((f) => /^mongod-.+-(\d+\.\d+\.\d+)(?:\.exe)?$/.exec(f)?.[1])
    .filter((v): v is string => Boolean(v))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  return versions.length > 0 ? { version: versions[0] } : undefined;
}

export default async function globalSetup(): Promise<void> {
  mkdirSync(here, { recursive: true });

  // 1. Isolated Mongo replica set (transactions require RS).
  const binary = resolveCachedMongoBinary();
  const replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    ...(binary ? { binary } : {}),
  });
  const mongoUri = replSet.getUri().replace('/?', '/unqu-e2e?');

  // 2. Backend on :4000 against the isolated DB.
  const backend = spawnLogged(
    'server',
    'npx',
    ['tsx', 'src/index.ts'],
    serverDir,
    {
      MONGODB_URI: mongoUri,
      PORT: String(API_PORT),
      CLIENT_URL: APP,
      NODE_ENV: 'test',
      JWT_SECRET: randomBytes(48).toString('base64url'),
      LOG_LEVEL: 'warn',
      // The suite performs many auth calls from one IP (localhost); the
      // production per-IP limits (10 login / 30 register / 15min) would
      // 429 mid-run. E2E stack only — production defaults unchanged.
      RATE_LIMIT_LOGIN_MAX: '10000',
      RATE_LIMIT_REGISTER_MAX: '10000',
      RATE_LIMIT_PUBLIC_MAX: '10000',
    },
  );
  await waitFor(`${API}/health`);

  // 3. Vite dev server on :5173 (proxies /api + /socket.io → :4000).
  const client = spawnLogged('client', 'npm', ['run', 'dev', '--', '--port', String(APP_PORT), '--strictPort'], clientDir, { VITE_API_TARGET: `http://localhost:${API_PORT}` });
  await waitFor(APP);

  writeFileSync(
    stateFile,
    JSON.stringify({ backendPid: backend.pid, clientPid: client.pid, mongoUri }),
  );

  // 4. Seed tenant + event + workflow + counter entirely via REST API.
  const email = `e2e-${Date.now()}@unqu.test`;
  const reg = await api('POST', '/auth/register', {
    name: 'E2E Admin',
    email,
    password: 'e2e-password-123',
    organization: { name: 'E2E Org', slug: `e2e-${Date.now()}` },
  });
  if (!reg.ok) throw new Error(`register failed: ${reg.status} ${JSON.stringify(reg.body)}`);
  const login = await api('POST', '/auth/login', { email, password: 'e2e-password-123' });
  if (!login.ok) throw new Error(`login failed: ${login.status}`);
  const token = login.body.data.accessToken as string;
  const orgId = reg.body.data.organization.id as string;

  const eventRes = await api('POST', `/organizations/${orgId}/events`, { name: 'E2E Event' }, token);
  if (!eventRes.ok) throw new Error(`event create failed: ${eventRes.status} ${JSON.stringify(eventRes.body)}`);
  const eventId = eventRes.body.data.event.id as string;
  await api('POST', `/events/${eventId}/activate`, {}, token);

  const counterRes = await api(
    'POST',
    `/events/${eventId}/counters`,
    { name: 'Counter 1', code: 'C1', stepKeys: ['step-a'] },
    token,
  );
  if (!counterRes.ok) throw new Error(`counter create failed: ${counterRes.status} ${JSON.stringify(counterRes.body)}`);
  const counterId = counterRes.body.data.counter.id as string;

  const wfRes = await api('POST', `/events/${eventId}/workflows`, { name: 'E2E Workflow' }, token);
  if (!wfRes.ok) throw new Error(`workflow create failed: ${wfRes.status} ${JSON.stringify(wfRes.body)}`);
  const workflowId = wfRes.body.data.workflow.id as string;

  const verRes = await api('POST', `/workflows/${workflowId}/versions`, {}, token);
  if (!verRes.ok) throw new Error(`version create failed: ${verRes.status} ${JSON.stringify(verRes.body)}`);
  const versionId = verRes.body.data.version.id as string;

  const stepRes = await api(
    'POST',
    `/workflowversions/${versionId}/steps`,
    { key: 'step-a', name: 'Step A', estimatedDurationSec: 60, counterIds: [counterId] },
    token,
  );
  if (!stepRes.ok) throw new Error(`step add failed: ${stepRes.status} ${JSON.stringify(stepRes.body)}`);

  const pub = await api('POST', `/workflowversions/${versionId}/publish`, {}, token);
  if (!pub.ok) throw new Error(`publish failed: ${pub.status} ${JSON.stringify(pub.body)}`);

  // workflow status draft→active AND active-version pointer → published v2
  await api('POST', `/workflows/${workflowId}/activate`, {}, token);
  const act = await api('POST', `/workflows/${workflowId}/activate`, { versionId }, token);
  if (!act.ok) throw new Error(`activate version failed: ${act.status} ${JSON.stringify(act.body)}`);

  // 5. Operator fixture (UNQU-711): register → admin invite (OPERATOR) →
  // self-accept via the new members/accept endpoint → assign seeded counter.
  // Exercises the real onboarding path end-to-end.
  const opEmail = `e2e-op-${Date.now()}@unqu.test`;
  const opPassword = 'e2e-operator-123';
  const opReg = await api('POST', '/auth/register', { name: 'E2E Operator', email: opEmail, password: opPassword });
  if (!opReg.ok) throw new Error(`operator register failed: ${opReg.status} ${JSON.stringify(opReg.body)}`);
  const opLogin = await api('POST', '/auth/login', { email: opEmail, password: opPassword });
  if (!opLogin.ok) throw new Error(`operator login failed: ${opLogin.status}`);
  const opToken = opLogin.body.data.accessToken as string;
  const opUserId = opLogin.body.data.user.id as string;

  const invite = await api('POST', `/organizations/${orgId}/members`, { userId: opUserId, role: 'OPERATOR' }, token);
  if (!invite.ok) throw new Error(`operator invite failed: ${invite.status} ${JSON.stringify(invite.body)}`);
  const accept = await api('POST', `/organizations/${orgId}/members/accept`, {}, opToken);
  if (!accept.ok) throw new Error(`operator accept failed: ${accept.status} ${JSON.stringify(accept.body)}`);
  const assign = await api('POST', `/counters/${counterId}/assignments`, { userId: opUserId }, token);
  if (!assign.ok) throw new Error(`operator assign failed: ${assign.status} ${JSON.stringify(assign.body)}`);

  writeFileSync(
    fixtureFile,
    JSON.stringify({
      apiBase: API, appBase: APP, token, orgId, eventId, counterId, workflowId, versionId, email, password: 'e2e-password-123',
      operator: { email: opEmail, password: opPassword, userId: opUserId },
    }),
  );
  // keep replSet alive for the test process lifetime — globalTeardown stops it
  // via a second state file entry handled there (mongoUri only; replSet object
  // cannot cross processes, so teardown kills by PID and the replset binary
  // exits with the parent).
  (globalThis as Record<string, unknown>).__e2eReplSet = replSet;
}
