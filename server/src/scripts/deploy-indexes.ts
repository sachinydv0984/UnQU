import 'dotenv/config';
import mongoose from 'mongoose';
import { config } from '../config/index.js';
import {
  applyIndexDeployment,
  planIndexDeployment,
  verifyIndexDeployment,
  type PlannedIndex,
} from '../lib/indexDeploy.js';

// Import every model so mongoose.models is fully registered before inventory.
import '../models/user.model.js';
import '../models/organization.model.js';
import '../models/membership.model.js';
import '../models/event.model.js';
import '../models/workflow.model.js';
import '../models/workflowVersion.model.js';
import '../models/counter.model.js';
import '../models/operatorAssignment.model.js';
import '../models/ticket.model.js';
import '../models/processLog.model.js';
import '../models/sequence.model.js';
import '../models/idempotencyRecord.model.js';

/**
 * UNQU-911 — explicit, production-safe index deployment.
 *
 *   tsx src/scripts/deploy-indexes.ts --check   preflight only (read-only)
 *   tsx src/scripts/deploy-indexes.ts --apply   create missing indexes
 *
 * Exit codes: 0 success · 1 missing/conflict/failure · 2 usage error.
 * --check exits non-zero when required indexes are missing or conflicts
 * exist. Never drops or replaces indexes; conflicts require manual
 * resolution. Run serialized — do not run two --apply processes at once.
 */

const USAGE = `Usage: tsx src/scripts/deploy-indexes.ts --check|--apply
  --check   report missing/equivalent/conflicting/unexpected indexes (no changes)
  --apply   create missing indexes, then verify the catalog`;

function fmt(idx: PlannedIndex): string {
  const opts = [
    idx.options.unique ? 'unique' : '',
    idx.options.sparse ? 'sparse' : '',
    idx.options.partialFilterExpression ? 'partial' : '',
    idx.options.expireAfterSeconds ? `ttl:${idx.options.expireAfterSeconds}s` : '',
    idx.options.collation ? 'collation' : '',
    idx.options.name ? `name:${idx.options.name}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  return `    ${idx.keySpec}${opts ? `  [${opts}]` : ''}`;
}

function printPlan(plans: Awaited<ReturnType<typeof planIndexDeployment>>) {
  for (const plan of plans) {
    const missing = plan.indexes.filter((i) => i.status === 'missing');
    const conflicts = plan.indexes.filter((i) => i.status === 'conflict');
    const equiv = plan.indexes.filter((i) => i.status === 'equivalent');
    console.log(
      `\n${plan.collection} (${plan.model}) — ${equiv.length} ok, ${missing.length} missing, ${conflicts.length} conflict, ${plan.unexpected.length} unexpected`,
    );
    for (const i of missing) console.log(`  MISSING   ${fmt(i)}`);
    for (const i of equiv) console.log(`  ok        ${fmt(i)}`);
    for (const i of conflicts) {
      console.log(`  CONFLICT  ${fmt(i)}`);
      console.log(`            existing: ${i.existingName ?? '?'} (${i.existingKeySpec}) — same keys, different options`);
    }
    for (const u of plan.unexpected) {
      console.log(`  UNEXPECTED ${u.name} (${u.keySpec}) — not in schema inventory; left untouched`);
    }
  }
}

async function main(): Promise<number> {
  const mode = process.argv[2];
  if (mode !== '--check' && mode !== '--apply') {
    console.error(USAGE);
    return 2;
  }

  // Connect explicitly — do NOT use connectDatabase() (it swallows errors;
  // a deploy script must fail loudly on connection/auth problems).
  const uri = config.MONGODB_URI;
  const dbName = new URL(uri.replace(/^mongodb(\+srv)?:/, 'http:')).pathname.slice(1) || undefined;
  console.log(`connecting to mongodb${dbName ? ` database "${dbName}"` : ''}…`);
  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (!db) throw new Error('no database handle after connect');

  try {
    if (mode === '--check') {
      const plans = await planIndexDeployment(db);
      printPlan(plans);
      const missing = plans.flatMap((p) => p.indexes.filter((i) => i.status === 'missing'));
      const conflicts = plans.flatMap((p) => p.indexes.filter((i) => i.status === 'conflict'));
      const unexpected = plans.flatMap((p) => p.unexpected);
      console.log(
        `\npreflight: ${missing.length} missing, ${conflicts.length} conflicting, ${unexpected.length} unexpected, ${plans.flatMap((p) => p.indexes).length - missing.length - conflicts.length} equivalent`,
      );
      if (conflicts.length > 0) {
        console.error('\nCONFLICTS require manual resolution — see docs/DATABASE_OPERATIONS.md');
        return 1;
      }
      if (missing.length > 0) {
        console.error('\nrequired indexes are missing — run with --apply');
        return 1;
      }
      console.log('catalog is up to date');
      return 0;
    }

    const result = await applyIndexDeployment(db);
    // Report what the planner now sees (post-apply state).
    const plans = await planIndexDeployment(db);
    for (const plan of plans) {
      for (const i of plan.indexes) {
        if (result.created.some((c) => c.collection === i.collection && c.keySpec === i.keySpec)) {
          console.log(`CREATED    ${plan.collection} ${i.keySpec}`);
        }
      }
    }
    for (const c of result.conflicts) {
      console.error(`CONFLICT   ${c.collection} ${c.keySpec} — existing ${c.existingName} has different options; resolve manually, nothing was changed`);
    }
    for (const b of result.duplicateBlocks) {
      console.error(`DUPLICATE  ${b.index.collection} ${b.index.keySpec} — refused: ${b.detail}`);
    }
    for (const f of result.failures) {
      console.error(`FAILED     ${f.index.collection} ${f.index.keySpec} — ${f.error}`);
    }

    const verify = await verifyIndexDeployment(db);
    if (
      result.conflicts.length > 0 ||
      result.duplicateBlocks.length > 0 ||
      result.failures.length > 0 ||
      verify.missing.length > 0 ||
      verify.conflicts.length > 0
    ) {
      console.error('\nindex deployment incomplete — see messages above');
      return 1;
    }
    console.log(
      `\napply complete: ${result.created.length} created, ${result.skipped.length} already present, catalog verified`,
    );
    return 0;
  } finally {
    await mongoose.disconnect();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('index deployment failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
