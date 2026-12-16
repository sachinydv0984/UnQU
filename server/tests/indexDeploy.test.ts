import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mongoose, { Types } from 'mongoose';
import {
  applyIndexDeployment,
  checkDuplicateData,
  getRequiredIndexes,
  keySpecOf,
  planIndexDeployment,
  semanticOptions,
  verifyIndexDeployment,
} from '../src/lib/indexDeploy.js';
import { clearTestDb, connectTestDb, disconnectTestDb } from './helpers/db.js';

/**
 * UNQU-911 — index deployment utility tests against the real
 * mongodb-memory-server replica set (actual MongoDB index catalog —
 * not mocks).
 */

const ALL_MODELS = () => Object.values(mongoose.models);

async function ensureAllIndexes() {
  await Promise.all(ALL_MODELS().map((m) => m.init()));
}

async function dropIndex(collection: string, name: string) {
  try {
    await mongoose.connection.db!.collection(collection).dropIndex(name);
  } catch (e) {
    if ((e as { codeName?: string }).codeName !== 'IndexNotFound') throw e;
  }
}

async function indexNames(collection: string): Promise<string[]> {
  const cur = await mongoose.connection.db!.collection(collection).listIndexes();
  return (await cur.toArray()).map((i) => i.name as string);
}

beforeAll(async () => {
  await connectTestDb();
  await import('../src/models/user.model.js');
  await import('../src/models/organization.model.js');
  await import('../src/models/membership.model.js');
  await import('../src/models/event.model.js');
  await import('../src/models/workflow.model.js');
  await import('../src/models/workflowVersion.model.js');
  await import('../src/models/counter.model.js');
  await import('../src/models/operatorAssignment.model.js');
  await import('../src/models/ticket.model.js');
  await import('../src/models/processLog.model.js');
  await import('../src/models/sequence.model.js');
  await import('../src/models/idempotencyRecord.model.js');
  await ensureAllIndexes();
});
beforeEach(clearTestDb);
afterAll(disconnectTestDb);

describe('UNQU-911 index inventory + normalization', () => {
  it('discovers every declared model index with correct key order and options', () => {
    const idx = getRequiredIndexes();
    const specs = idx.map((i) => `${i.collection}:${i.keySpec}`);
    expect(specs).toContain('tickets:eventId:1,currentStepKey:1,status:1,stepEnteredAt:1,sequence:1');
    expect(specs).toContain('tickets:eventId:1,token:1');
    expect(specs).toContain('tickets:lookupToken:1');
    expect(specs).toContain('tickets:eventId:1,idempotencyKey:1');
    expect(specs).toContain('workflows:eventId:1');
    expect(specs).toContain('workflowversions:workflowId:1,versionNumber:1');
    expect(specs).toContain('counters:eventId:1,code:1');
    expect(specs).toContain('operatorassignments:counterId:1,userId:1');
    expect(specs).toContain('memberships:userId:1,organizationId:1');
    expect(specs).toContain('idempotencyrecords:organizationId:1,operation:1,scopeId:1,key:1');

    const ticketToken = idx.find((i) => i.collection === 'tickets' && i.keySpec === 'eventId:1,token:1')!;
    expect(ticketToken.options.unique).toBe(true);
    const lookup = idx.find((i) => i.collection === 'tickets' && i.keySpec === 'lookupToken:1')!;
    expect(lookup.options.unique).toBe(true);
    expect(lookup.options.sparse).toBe(true);
    const idem = idx.find((i) => i.collection === 'tickets' && i.keySpec === 'eventId:1,idempotencyKey:1')!;
    expect(idem.options.unique).toBe(true);
    expect(idem.options.partialFilterExpression).toEqual({ idempotencyKey: { $type: 'string' } });
    const oneActive = idx.find((i) => i.collection === 'workflows' && i.keySpec === 'eventId:1')!;
    expect(oneActive.options.unique).toBe(true);
    expect(oneActive.options.partialFilterExpression).toEqual({ status: 'active' });
    expect(oneActive.options.name).toBe('one_active_workflow_per_event');
    const assign = idx.find((i) => i.collection === 'operatorassignments' && i.keySpec === 'counterId:1,userId:1')!;
    expect(assign.options.unique).toBe(true);
    expect(assign.options.partialFilterExpression).toEqual({ status: 'active' });
  });

  it('keySpecOf preserves field order; semanticOptions normalizes defaults', () => {
    expect(keySpecOf({ a: 1, b: -1 })).toBe('a:1,b:-1');
    expect(keySpecOf({ a: 1, b: -1 })).not.toBe(keySpecOf({ b: -1, a: 1 }));
    // sparse:false ≡ absent; unique:true differs from absent; name ignored.
    expect(semanticOptions({ unique: true, sparse: false, name: 'x' })).toBe(
      semanticOptions({ unique: true, name: 'y' }),
    );
    expect(semanticOptions({ unique: true })).not.toBe(semanticOptions({}));
    expect(semanticOptions({ collation: { locale: 'en' } })).not.toBe(semanticOptions({}));
  });
});

describe('UNQU-911 preflight (read-only)', () => {
  it('reports a dropped index as missing and does NOT recreate it', async () => {
    const db = mongoose.connection.db!;
    await dropIndex('tickets', 'lookupToken_1');
    const before = await indexNames('tickets');
    expect(before).not.toContain('lookupToken_1');

    const plans = await planIndexDeployment(db);
    const ticketPlan = plans.find((p) => p.collection === 'tickets')!;
    expect(ticketPlan.indexes.some((i) => i.status === 'missing' && i.keySpec === 'lookupToken:1')).toBe(true);
    expect(await indexNames('tickets')).toEqual(before);
  });

  it('accepts equivalent existing indexes and reports unexpected ones without touching them', async () => {
    // Restore anything dropped by earlier tests, then add a foreign index.
    await applyIndexDeployment(mongoose.connection.db!);
    const db = mongoose.connection.db!;
    await db.collection('tickets').createIndex({ bogusField: 1 }, { name: 'legacy_bogus_idx' });

    const plans = await planIndexDeployment(db);
    const all = plans.flatMap((p) => p.indexes);
    expect(all.every((i) => i.status === 'equivalent')).toBe(true);
    const ticketPlan = plans.find((p) => p.collection === 'tickets')!;
    expect(ticketPlan.unexpected).toEqual([{ name: 'legacy_bogus_idx', keySpec: 'bogusField:1' }]);

    // Unexpected index is never modified or dropped by apply.
    await applyIndexDeployment(db);
    expect(await indexNames('tickets')).toContain('legacy_bogus_idx');
  });
});

describe('UNQU-911 apply', () => {
  it('creates missing indexes, is idempotent, and verifies the catalog', async () => {
    const db = mongoose.connection.db!;
    await dropIndex('tickets', 'lookupToken_1');
    await dropIndex('counters', 'eventId_1_code_1');

    const first = await applyIndexDeployment(db);
    expect(first.created.map((i) => i.keySpec).sort()).toEqual(['eventId:1,code:1', 'lookupToken:1']);
    expect(first.conflicts).toHaveLength(0);
    expect(first.duplicateBlocks).toHaveLength(0);
    expect(first.failures).toHaveLength(0);
    expect(await indexNames('tickets')).toContain('lookupToken_1');
    expect(await indexNames('counters')).toContain('eventId_1_code_1');

    const second = await applyIndexDeployment(db);
    expect(second.created).toHaveLength(0);
    expect(second.failures).toHaveLength(0);
    const verify = await verifyIndexDeployment(db);
    expect(verify.missing).toHaveLength(0);
    expect(verify.conflicts).toHaveLength(0);
  });

  it('duplicate-key data refuses ONLY the violating index; other missing indexes still deploy; records untouched', async () => {
    const db = mongoose.connection.db!;
    await dropIndex('memberships', 'userId_1_organizationId_1');
    await dropIndex('counters', 'eventId_1_status_1'); // a second missing, non-unique index
    const uid = new Types.ObjectId();
    const oid = new Types.ObjectId();
    await db.collection('memberships').insertMany([
      { userId: uid, organizationId: oid, role: 'OPERATOR', status: 'active' },
      { userId: uid, organizationId: oid, role: 'OPERATOR', status: 'active' },
    ]);

    const check = await checkDuplicateData(db, {
      collection: 'memberships',
      model: 'Membership',
      keySpec: 'userId:1,organizationId:1',
      key: { userId: 1, organizationId: 1 },
      options: { unique: true },
    });
    expect(check.duplicates).toBe(true);
    expect(check.unsupported).toBe(false);

    const result = await applyIndexDeployment(db);
    const memBlock = result.duplicateBlocks.find(
      (b) => b.index.collection === 'memberships' && b.index.keySpec === 'userId:1,organizationId:1',
    );
    expect(memBlock).toBeDefined();
    expect(memBlock!.detail).toMatch(/duplicate data/i);
    // Non-unique missing index still created.
    expect(result.created.some((i) => i.collection === 'counters' && i.keySpec === 'eventId:1,status:1')).toBe(true);
    // No creation was even attempted for the blocked index.
    expect(result.failures.find((f) => f.index.collection === 'memberships')).toBeUndefined();
    // Records untouched.
    expect(await db.collection('memberships').countDocuments({ userId: uid, organizationId: oid })).toBe(2);
    expect(await indexNames('memberships')).not.toContain('userId_1_organizationId_1');
  });

  it('partial unique index: duplicates OUTSIDE the partial filter do not block creation', async () => {
    const db = mongoose.connection.db!;
    // tickets (eventId,idempotencyKey) unique partial {idempotencyKey:{$type:'string'}}
    await dropIndex('tickets', 'eventId_1_idempotencyKey_1');
    const eid = new Types.ObjectId();
    // Two tickets same event, both WITHOUT idempotencyKey → allowed by partial unique.
    await db.collection('tickets').insertMany([
      { eventId: eid, token: 'A-1', sequence: 1, status: 'WAITING' },
      { eventId: eid, token: 'A-2', sequence: 2, status: 'WAITING' },
    ]);
    const result = await applyIndexDeployment(db);
    expect(result.duplicateBlocks.find((b) => b.index.keySpec === 'eventId:1,idempotencyKey:1')).toBeUndefined();
    expect(result.created.some((i) => i.keySpec === 'eventId:1,idempotencyKey:1')).toBe(true);
  });
});
