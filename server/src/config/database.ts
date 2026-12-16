import mongoose from 'mongoose';
import { config } from './index.js';
import { logger } from '../lib/logger.js';

export async function connectDatabase(): Promise<void> {
  mongoose.connection.on('connected', () =>
    logger.info('mongodb connected', { uri: config.MONGODB_URI.replace(/\/\/.*@/, '//***@') }),
  );
  mongoose.connection.on('error', (err) =>
    logger.error('mongodb connection error', { error: err.message }),
  );
  mongoose.connection.on('disconnected', () =>
    logger.warn('mongodb disconnected'),
  );

  try {
    await mongoose.connect(config.MONGODB_URI, {
      serverSelectionTimeoutMS: 5000,
    });
    try {
      const hello = await mongoose.connection.db?.admin().command({ hello: 1 });
      if (!hello?.setName) {
        logger.warn('mongodb is not running as a replica set — transactions require rs0', {
          hint: 'Initialize replica set rs0 (see LOCAL_SETUP.md)',
        });
      }
    } catch {
      // Non-fatal diagnostic check; restricted DB users may lack admin hello.
    }
  } catch (err) {
    logger.error('failed to connect to mongodb', {
      error: err instanceof Error ? err.message : String(err),
      hint: 'Verify MongoDB is running (replica set rs0) and MONGODB_URI in server/.env is valid',
    });
    // Do not crash: health endpoint and tests must work without a live DB.
    // Queue/auth features will fail until DB is reachable.
  }
}

export async function disconnectDatabase(): Promise<void> {
  await mongoose.disconnect();
}
