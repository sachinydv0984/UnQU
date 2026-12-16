import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

let replSet: MongoMemoryReplSet | undefined;
let connected = false;

/**
 * Pick an already-cached mongodb-memory-server version when no explicit
 * MONGOMS_VERSION/SYSTEM_BINARY is set and the default (7.0.24) is absent.
 * Avoids offline download failures while keeping fresh-cache downloads intact.
 */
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

/**
 * Single-node in-memory replica set. Transactions require a replica set, so
 * all DB-backed tests run against this — never against dev/prod databases.
 */
export async function connectTestDb(): Promise<void> {
  if (!replSet) {
    const binary = resolveCachedMongoBinary();
    replSet = await MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: 'wiredTiger' },
      ...(binary ? { binary } : {}),
    });
  }
  if (!connected) {
    await mongoose.connect(replSet.getUri());
    // autoIndex builds declared indexes asynchronously; await them so unique-
    // constraint tests can't race an in-progress build on a fresh replSet.
    await Promise.all(mongoose.modelNames().map((n) => mongoose.model(n).init()));
    connected = true;
  }
}

export async function clearTestDb(): Promise<void> {
  const collections = await mongoose.connection.db?.collections() ?? [];
  await Promise.all(collections.map((c) => c.deleteMany({})));
}

export async function disconnectTestDb(): Promise<void> {
  if (connected) {
    await mongoose.disconnect();
    connected = false;
  }
  if (replSet) {
    await replSet.stop();
    replSet = undefined;
  }
}
