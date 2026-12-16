import mongoose from 'mongoose';
import type { Db, Document } from 'mongodb';

/**
 * UNQU-911 — production-safe index deployment.
 *
 * Derives the required index catalog from the registered Mongoose models
 * (single source of truth — no duplicated definitions) and compares it to
 * the live MongoDB index catalog. Preflight is read-only; apply creates
 * only safely-missing indexes and never drops, replaces, or modifies
 * anything — including unexpected indexes, which are only reported.
 */

export interface RequiredIndex {
  collection: string;
  model: string;
  /** Ordered "field:direction" pairs, e.g. "eventId:1,currentStepKey:1". */
  keySpec: string;
  key: Record<string, 1 | -1 | '2d' | 'text' | 'hashed'>;
  options: {
    unique?: boolean;
    sparse?: boolean;
    partialFilterExpression?: Record<string, unknown>;
    expireAfterSeconds?: number;
    collation?: Record<string, unknown>;
    name?: string;
  };
}

interface IndexesEntry {
  name: string;
  key: Record<string, unknown>;
  // listIndexes flattens index options at the top level of each spec.
  [opt: string]: unknown;
}

/** Canonical ordered key spec — field order is significant in MongoDB. */
export function keySpecOf(key: Record<string, unknown>): string {
  return Object.entries(key)
    .map(([field, dir]) => `${field}:${String(dir)}`)
    .join(',');
}

/**
 * Semantic options that determine index equivalence.
 * Name/background/vintage are intentionally ignored; anything that
 * materially changes index behavior is compared.
 */
export function semanticOptions(options: Record<string, unknown>): string {
  const pick = (o: Record<string, unknown>) => ({
    unique: o.unique === true ? true : undefined,
    sparse: o.sparse === true ? true : undefined,
    partialFilterExpression: o.partialFilterExpression,
    expireAfterSeconds: o.expireAfterSeconds,
    collation: o.collation,
  });
  return JSON.stringify(pick(options), Object.keys(pick(options)).sort());
}

/**
 * Inventory every declared index across all registered Mongoose models.
 * The implicit `_id_` index is excluded — MongoDB always provides it.
 */
export function getRequiredIndexes(): RequiredIndex[] {
  const out: RequiredIndex[] = [];
  for (const [modelName, model] of Object.entries(mongoose.models)) {
    for (const [key, rawOptions] of model.schema.indexes()) {
      const options = (rawOptions ?? {}) as Record<string, unknown>;
      const name = typeof options.name === 'string' ? options.name : undefined;
      if (name === '_id_') continue;
      const keyRec = key as Record<string, 1 | -1 | '2d' | 'text' | 'hashed'>;
      const spec: RequiredIndex['options'] = {};
      if (options.unique === true) spec.unique = true;
      if (options.sparse === true) spec.sparse = true;
      if (options.partialFilterExpression)
        spec.partialFilterExpression = options.partialFilterExpression as Record<string, unknown>;
      if (typeof options.expireAfterSeconds === 'number')
        spec.expireAfterSeconds = options.expireAfterSeconds;
      if (options.collation) spec.collation = options.collation as Record<string, unknown>;
      if (name) spec.name = name;
      out.push({
        collection: model.collection.name,
        model: modelName,
        keySpec: keySpecOf(keyRec),
        key: keyRec,
        options: spec,
      });
    }
  }
  return out;
}

export type IndexStatus = 'missing' | 'equivalent' | 'conflict';

export interface PlannedIndex extends RequiredIndex {
  status: IndexStatus;
  /** For conflicts/equivalents: the matched existing index's name + key spec. */
  existingName?: string;
  existingKeySpec?: string;
}

export interface UnexpectedIndex {
  name: string;
  keySpec: string;
}

export interface CollectionPlan {
  collection: string;
  model: string;
  indexes: PlannedIndex[];
  /** Catalog indexes not required by the schema inventory (`_id_` excluded). */
  unexpected: UnexpectedIndex[];
}

/**
 * Compare required indexes against the live catalog. Read-only.
 * - MISSING: no existing index has the required ordered key spec.
 * - EQUIVALENT: same key spec AND same semantic options.
 * - CONFLICT: same key spec but different semantic options.
 * - UNEXPECTED: catalog index with no matching required key spec (reported,
 *   never modified).
 */
export async function planIndexDeployment(db: Db): Promise<CollectionPlan[]> {
  const required = getRequiredIndexes();
  const byCollection = new Map<string, RequiredIndex[]>();
  for (const idx of required) {
    const list = byCollection.get(idx.collection) ?? [];
    list.push(idx);
    byCollection.set(idx.collection, list);
  }

  const plans: CollectionPlan[] = [];
  for (const [collection, indexes] of byCollection) {
    let existing: IndexesEntry[] = [];
    try {
      const cursor = await db.collection(collection).listIndexes();
      existing = (await cursor.toArray()) as unknown as IndexesEntry[];
    } catch {
      // Collection may not exist yet — every index is "missing".
      existing = [];
    }

    const planned = indexes.map((req): PlannedIndex => {
      const sameKeys = existing.filter((e) => keySpecOf(e.key as Record<string, unknown>) === req.keySpec);
      if (sameKeys.length === 0) return { ...req, status: 'missing' };
      const reqSem = semanticOptions(req.options as unknown as Record<string, unknown>);
      const match = sameKeys.find((e) => semanticOptions(e) === reqSem);
      if (match) return { ...req, status: 'equivalent', existingName: match.name };
      const conflict = sameKeys[0];
      return {
        ...req,
        status: 'conflict',
        existingName: conflict.name,
        existingKeySpec: keySpecOf(conflict.key as Record<string, unknown>),
      };
    });

    const requiredSpecs = new Set(indexes.map((i) => i.keySpec));
    const unexpected = existing
      .filter((e) => e.name !== '_id_' && !requiredSpecs.has(keySpecOf(e.key as Record<string, unknown>)))
      .map((e) => ({ name: e.name, keySpec: keySpecOf(e.key as Record<string, unknown>) }));

    plans.push({ collection, model: indexes[0].model, indexes: planned, unexpected });
  }
  return plans;
}

export interface DuplicateGroup {
  collection: string;
  keySpec: string;
  /** Number of duplicate groups found (document contents never exposed). */
  groups: number;
  sampleKeys: unknown[][];
}

export interface DuplicateCheck {
  /** true when duplicates were found under index semantics. */
  duplicates: boolean;
  /** true when the check could not faithfully reproduce index semantics. */
  unsupported: boolean;
  reason?: string;
  group?: DuplicateGroup;
}

/**
 * Preflight for unique indexes: count duplicate groups under the index's
 * exact key + partialFilterExpression + sparse semantics. Read-only and
 * bounded; document contents are never exposed. If the semantics cannot be
 * reproduced, returns `unsupported` — callers must treat that as unsafe,
 * never as "no duplicates".
 */
export async function checkDuplicateData(db: Db, idx: RequiredIndex): Promise<DuplicateCheck> {
  if (!idx.options.unique) return { duplicates: false, unsupported: false };

  const fields = Object.keys(idx.key);
  const pfe = idx.options.partialFilterExpression as Record<string, unknown> | undefined;
  const sparseOr = idx.options.sparse
    ? // Sparse compound indexes contain an entry when ANY key field exists.
      { $or: fields.map((f) => ({ [f]: { $exists: true } })) }
    : undefined;

  let match: Record<string, unknown> | undefined;
  if (pfe && sparseOr) match = { $and: [pfe, sparseOr] };
  else if (pfe) match = { ...pfe };
  else if (sparseOr) match = sparseOr;

  const pipeline: Document[] = [];
  if (match && Object.keys(match).length > 0) pipeline.push({ $match: match as Document });
  pipeline.push(
    { $group: { _id: Object.fromEntries(fields.map((f) => [f, `$${f}`])), n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
    { $limit: 10 },
  );
  try {
    const groups = await db.collection(idx.collection).aggregate(pipeline).toArray();
    if (groups.length === 0) return { duplicates: false, unsupported: false };
    return {
      duplicates: true,
      unsupported: false,
      group: {
        collection: idx.collection,
        keySpec: idx.keySpec,
        groups: groups.length,
        sampleKeys: groups.map((g) => Object.values(g._id as Record<string, unknown>)),
      },
    };
  } catch (err) {
    return {
      duplicates: false,
      unsupported: true,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/** @deprecated alias kept for callers — prefer checkDuplicateData. */
export async function findDuplicateGroups(db: Db, idx: RequiredIndex) {
  const r = await checkDuplicateData(db, idx);
  return r.group ?? null;
}

export interface ApplyResult {
  created: PlannedIndex[];
  skipped: PlannedIndex[];
  conflicts: PlannedIndex[];
  /** Missing indexes refused because duplicate data (or unsupported preflight) exists. */
  duplicateBlocks: { index: PlannedIndex; detail: string }[];
  failures: { index: PlannedIndex; error: string }[];
}

const MONGO_INDEX_CONFLICT_CODES = new Set([85, 86]); // IndexOptionsConflict, IndexKeySpecsConflict

/**
 * Create missing indexes — only those classified as safely missing.
 *
 * - Equivalent indexes are skipped untouched.
 * - Conflicting indexes are reported, never modified.
 * - Missing UNIQUE indexes undergo duplicate-data preflight FIRST; if
 *   duplicates exist (or semantics can't be reproduced), that index is
 *   refused — other safe indexes still deploy.
 * - On MongoDB index-conflict errors (concurrent creator), the catalog is
 *   re-read: if the index now exists equivalently it counts as verified,
 *   otherwise it is a failure.
 * - Nothing is ever dropped, replaced, renamed, or rebuilt.
 */
export async function applyIndexDeployment(db: Db): Promise<ApplyResult> {
  const plans = await planIndexDeployment(db);
  const result: ApplyResult = { created: [], skipped: [], conflicts: [], duplicateBlocks: [], failures: [] };

  const missing = plans.flatMap((p) => p.indexes.filter((i) => i.status === 'missing'));

  // Upfront duplicate preflight for every missing unique index.
  const blocked = new Map<string, string>();
  for (const idx of missing) {
    if (!idx.options.unique) continue;
    const check = await checkDuplicateData(db, idx);
    if (check.unsupported) {
      blocked.set(idx.keySpec + '@' + idx.collection, `duplicate preflight unsupported: ${check.reason}`);
    } else if (check.duplicates) {
      blocked.set(
        idx.keySpec + '@' + idx.collection,
        `duplicate data present (${check.group!.groups}+ group(s) under index semantics) — deduplicate manually`,
      );
    }
  }

  for (const plan of plans) {
    for (const idx of plan.indexes) {
      if (idx.status === 'equivalent') {
        result.skipped.push(idx);
        continue;
      }
      if (idx.status === 'conflict') {
        result.conflicts.push(idx);
        continue;
      }
      const blockKey = idx.keySpec + '@' + idx.collection;
      if (blocked.has(blockKey)) {
        result.duplicateBlocks.push({ index: idx, detail: blocked.get(blockKey)! });
        continue;
      }
      try {
        // Mongoose-declared names are intentional (e.g. one_active_workflow_per_event)
        // — pass them through; MongoDB accepts explicit names.
        await db.collection(idx.collection).createIndex(idx.key as Document, { ...idx.options } as never);
        result.created.push(idx);
      } catch (err) {
        const e = err as { code?: number; codeName?: string; message?: string };
        if (e.code != null && MONGO_INDEX_CONFLICT_CODES.has(e.code)) {
          // Ambiguous concurrent result — re-read the live catalog.
          const recheck = await planIndexDeployment(db);
          const now = recheck
            .flatMap((p) => p.indexes)
            .find((i) => i.collection === idx.collection && i.keySpec === idx.keySpec);
          if (now?.status === 'equivalent') {
            result.skipped.push({ ...idx, status: 'equivalent', existingName: now.existingName });
            continue;
          }
        }
        result.failures.push({
          index: idx,
          error: `${e.codeName ?? ''} ${e.code ?? ''} ${e.message ?? String(err)}`.trim(),
        });
      }
    }
  }
  return result;
}

/** Re-run planning after apply — used for post-verification. */
export async function verifyIndexDeployment(
  db: Db,
): Promise<{ missing: PlannedIndex[]; conflicts: PlannedIndex[]; unexpected: UnexpectedIndex[] }> {
  const plans = await planIndexDeployment(db);
  const missing: PlannedIndex[] = [];
  const conflicts: PlannedIndex[] = [];
  const unexpected: UnexpectedIndex[] = [];
  for (const p of plans) {
    for (const i of p.indexes) {
      if (i.status === 'missing') missing.push(i);
      if (i.status === 'conflict') conflicts.push(i);
    }
    unexpected.push(...p.unexpected);
  }
  return { missing, conflicts, unexpected };
}
