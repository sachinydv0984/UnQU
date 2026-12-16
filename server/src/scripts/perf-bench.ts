import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { Server as SocketIOServer } from 'socket.io';
import { io as ioc, type Socket } from 'socket.io-client';
import { createApp } from '../app.js';
import { attachSocketGateway } from '../socket/gateway.js';
import { setRealtimeIo } from '../lib/realtime.js';
import { signAccessToken } from '../lib/jwt.js';
import { hashPassword } from '../lib/password.js';
import { User } from '../models/user.model.js';
import { Organization } from '../models/organization.model.js';
import { Membership } from '../models/membership.model.js';
import { Event } from '../models/event.model.js';
import { Workflow } from '../models/workflow.model.js';
import { WorkflowVersion } from '../models/workflowVersion.model.js';
import { Counter } from '../models/counter.model.js';
import { Ticket } from '../models/ticket.model.js';

/**
 * UNQU-909 performance baseline bench — isolated mongodb-memory-server
 * replica set + real HTTP server + real Socket.IO gateway. NOT a production
 * benchmark; measures relative latency/throughput and correctness under
 * concurrency. Run: `npx tsx src/scripts/perf-bench.ts`
 */

interface Stats { n: number; ok: number; fail: number; rps: number; p50: number; p90: number; p95: number; p99: number; max: number }

function pct(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

function stats(lat: number[], ms: number, ok: number, fail: number): Stats {
  const s = [...lat].sort((a, b) => a - b);
  return {
    n: lat.length, ok, fail, rps: +(lat.length / (ms / 1000)).toFixed(1),
    p50: +pct(s, 50).toFixed(1), p90: +pct(s, 90).toFixed(1),
    p95: +pct(s, 95).toFixed(1), p99: +pct(s, 99).toFixed(1),
    max: +(s[s.length - 1] ?? 0).toFixed(1),
  };
}

async function run(
  name: string,
  tasks: (() => Promise<{ status: number; ms: number }>)[],
  concurrency = 1,
): Promise<Stats> {
  const lat: number[] = [];
  let ok = 0, fail = 0;
  const t0 = performance.now();
  let idx = 0;
  async function worker() {
    while (idx < tasks.length) {
      const i = idx++;
      try {
        const r = await tasks[i]();
        lat.push(r.ms);
        if (r.status >= 200 && r.status < 300) ok++; else fail++;
      } catch {
        fail++;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  const ms = performance.now() - t0;
  const st = stats(lat, ms, ok, fail);
  console.log(`${name.padEnd(46)} n=${st.n} ok=${st.ok} fail=${st.fail} rps=${st.rps} p50=${st.p50} p95=${st.p95} p99=${st.p99} max=${st.max}`);
  return st;
}

const J = (o: unknown) => ({ 'content-type': 'application/json', ...(o as object) });

async function main() {
  console.log('UNQU-909 perf bench — mongodb-memory-server replSet (isolated)\n');
  // UNQU-910: BENCH_MONGODB_URI points at a real (production-like) MongoDB —
  // e.g. mongodb://host:27017/unqu_perf?replicaSet=rs0. Otherwise isolated
  // in-memory replSet. The target DB is dropped before/after by the caller.
  const benchUri = process.env.BENCH_MONGODB_URI;
  let replSet: MongoMemoryReplSet | undefined;
  if (benchUri) {
    await mongoose.connect(benchUri);
    console.log('bench target: BENCH_MONGODB_URI (external MongoDB)');
  } else {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    await mongoose.connect(replSet.getUri());
    console.log('bench target: mongodb-memory-server replSet (isolated)');
  }
  const app = createApp();
  const httpServer: HttpServer = createServer(app);
  const sio = new SocketIOServer(httpServer);
  attachSocketGateway(sio);
  setRealtimeIo(sio);
  await new Promise<void>((r) => httpServer.listen(0, r));
  const base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  const api = (path: string, opts: { method?: string; token?: string; body?: unknown } = {}) => {
    const t0 = performance.now();
    return fetch(base + path, {
      method: opts.method ?? 'GET',
      headers: {
        ...(opts.body !== undefined ? J({}) : {}),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(20000),
    }).then(async (res) => ({ status: res.status, ms: performance.now() - t0, body: await res.json().catch(() => null) }));
  };

  // ---- seed ----
  const user = await User.create({ name: 'Bench', email: 'bench@x.com', passwordHash: hashPassword('password-123') });
  const org = await Organization.create({ name: 'BenchOrg', slug: 'bench-org' });
  await Membership.create({ userId: user._id, organizationId: org._id, role: 'ORG_ADMIN', status: 'active' });
  const token = signAccessToken({ id: String(user._id), authVersion: user.authVersion });
  const H = { authorization: `Bearer ${token}` };
  const event = await Event.create({ organizationId: org._id, name: 'Bench', tokenPrefix: 'TKT', status: 'active' });
  const counters = await Promise.all([1, 2].map((i) =>
    Counter.create({ organizationId: org._id, eventId: event._id, name: `C${i}`, code: `C${i}`, status: 'active', stepKeys: ['a'] })));
  const workflow = await Workflow.create({ organizationId: org._id, eventId: event._id, name: 'W', status: 'active' });
  const version = await WorkflowVersion.create({
    organizationId: org._id, workflowId: workflow._id, versionNumber: 1, status: 'PUBLISHED',
    steps: [{ key: 'a', name: 'A', position: 0, estimatedDurationSec: 60, enabled: true, counterIds: counters.map((c) => c._id) }],
    publishedAt: new Date(),
  });
  await Workflow.updateOne({ _id: workflow._id }, { $set: { activeVersionId: version._id } });
  const ev = String(event._id);
  const issue = () => api(`/api/v1/events/${ev}/tickets`, { method: 'POST', token, body: {} });

  // ---- P1: issuance sequential ----
  await run('P1 issuance sequential x100', Array.from({ length: 100 }, () => () => issue()), 1);

  // ---- P2: issuance bursts ----
  const burst = await run('P2 issuance 4x25 concurrent', Array.from({ length: 100 }, () => () => issue()), 25);
  const seqs = await Ticket.find({ eventId: event._id }).select('sequence').lean();
  const uniq = new Set(seqs.map((s) => s.sequence));
  console.log(`   correctness: ${seqs.length} tickets, ${uniq.size} unique sequences ${uniq.size === seqs.length ? 'OK' : 'FAIL'}`);

  // ---- P3: queue snapshot at growing sizes ----
  for (const target of [200, 400]) {
    const cur = await Ticket.countDocuments({ eventId: event._id });
    const need = target - cur;
    if (need > 0) {
      const t0 = performance.now();
      // bounded batches — unbounded concurrent txns can overwhelm the
      // single-node in-memory mongod (unlike production hardware)
      for (let i = 0; i < need; i += 25) {
        await Promise.all(Array.from({ length: Math.min(25, need - i) }, () => issue()));
      }
      console.log(`   seeded to ${target} tickets in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
    }
    await run(`P3 queue snapshot @${target} waiting`, [() => api(`/api/v1/events/${ev}/queue`, { token })], 1);
  }

  // ---- P4: call-next concurrency ----
  const callNext = (c: (typeof counters)[number]) =>
    api(`/api/v1/counters/${c._id}/call-next`, { method: 'POST', token, body: {} });
  const cn = await run('P4 call-next 2 counters x40 mixed', Array.from({ length: 80 }, (_, i) => () => callNext(counters[i % 2])), 8);
  const claimed = await Ticket.countDocuments({ eventId: event._id, status: { $in: ['CALLED', 'SERVING'] } });
  console.log(`   correctness: ${claimed} tickets claimed (expect <=80, no dupes by state machine)`);

  // ---- P5: transitions ----
  const waitingSample = await Ticket.find({ eventId: event._id, status: 'CALLED' }).limit(40).select('_id').lean();
  const serveComplete: (() => Promise<{ status: number; ms: number }>)[] = [];
  for (const t of waitingSample) {
    serveComplete.push(async () => {
      const t0 = performance.now();
      const r1 = await api(`/api/v1/tickets/${t._id}/serve`, { method: 'POST', token, body: {} });
      const ms = performance.now() - t0;
      return { status: r1.status, ms };
    });
  }
  await run('P5 serve x40 (CALLED->SERVING)', serveComplete, 8);

  // ---- P6: public lookup ----
  const lt = (await Ticket.findOne({ eventId: event._id }).select('lookupToken').lean())!.lookupToken!;
  await run('P6 public lookup x200', Array.from({ length: 200 }, () => () =>
    api(`/api/v1/public/tickets/lookup?token=${lt}`)), 20);

  // ---- P7: analytics ----
  for (const path of ['queue', 'report']) {
    await run(`P7 GET /events/:id/${path}`, Array.from({ length: 20 }, () => () =>
      api(`/api/v1/events/${ev}/${path}`, { token })), 4);
  }

  // ---- P8: socket fan-out ----
  const sockets: Socket[] = [];
  const connectN = async (n: number) => {
    for (let i = 0; i < n; i++) {
      const s = await new Promise<Socket>((res, rej) => {
        const c = ioc(base, { auth: { token }, transports: ['websocket'], reconnection: false });
        c.on('connect', () => res(c));
        c.on('connect_error', rej);
      });
      sockets.push(s);
      await new Promise<void>((res) => {
        s.emit('subscribe', { scope: 'event', id: ev }, (r: { ok: boolean }) => res());
      });
    }
  };
  const tConn = performance.now();
  await connectN(50);
  console.log(`P8 socket: 50 conns+subscribes in ${((performance.now() - tConn) / 1000).toFixed(1)}s`);
  // measure fan-out: time until all 50 receive queue:updated on a call-next
  const received = new Array(sockets.length).fill(false);
  sockets.forEach((s, i) => s.on('queue:updated', () => { received[i] = true; }));
  const tFan = performance.now();
  await api(`/api/v1/counters/${counters[0]._id}/call-next`, { method: 'POST', token, body: {} });
  await new Promise((r) => setTimeout(r, 1500));
  const fanMs = performance.now() - tFan;
  console.log(`P8 fan-out: ${received.filter(Boolean).length}/50 sockets received queue:updated in ${fanMs.toFixed(0)}ms`);
  for (const s of sockets) s.disconnect();

  await new Promise((r) => sio.close(() => r(undefined)));
  await new Promise((r) => httpServer.close(() => r(undefined)));
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
  console.log('\ndone');
}

main().catch((e) => { console.error(e); process.exit(1); });
