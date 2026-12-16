import { createServer } from 'node:http';
import { Server as SocketIOServer } from 'socket.io';
import { config } from './config/index.js';
import { createApp } from './app.js';
import { connectDatabase, disconnectDatabase } from './config/database.js';
import { logger } from './lib/logger.js';
import { setRealtimeIo } from './lib/realtime.js';
import { attachSocketGateway } from './socket/gateway.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main(): Promise<void> {
  await connectDatabase();

  const app = createApp();
  const httpServer = createServer(app);

  // UNQU-601/602/603/604: authenticated gateway + tenant-scoped rooms +
  // post-commit queue:updated broadcasts (SYSTEM_ARCHITECTURE §4.3/§5.2).
  const io = new SocketIOServer(httpServer, {
    cors: { origin: config.CLIENT_URL, credentials: true },
  });
  attachSocketGateway(io);
  setRealtimeIo(io);

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      logger.fatal(`port ${config.PORT} is already in use`, {
        port: config.PORT,
        hint: 'Stop the existing process on this port or change PORT in server/.env',
      });
    } else {
      logger.fatal('http server listen error', {
        error: err.message,
        code: err.code,
      });
    }
    void disconnectDatabase().finally(() => process.exit(1));
  });

  httpServer.listen(config.PORT, () => {
    logger.info('server listening', { port: config.PORT, env: config.NODE_ENV });
  });

  // UNQU-910 graceful shutdown: stop new work, drain in-flight requests,
  // disconnect sockets, then close Mongo. io.close() drops long-lived
  // websocket connections so httpServer.close() can finish; a hard timeout
  // prevents a stuck drain from hanging the orchestrator's kill window.
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('shutdown signal received', { signal });

    const force = setTimeout(() => {
      logger.error('shutdown drain timeout — forcing exit');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    force.unref();

    void (async () => {
      await new Promise<void>((resolve) => io.close(() => resolve()));
      // io.close() already dropped websocket connections; Node ≥19 closes
      // idle keep-alive sockets on server.close(), in-flight requests drain.
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await disconnectDatabase();
      clearTimeout(force);
      logger.info('shutdown complete');
      process.exit(0);
    })().catch((err) => {
      logger.error('shutdown error', { error: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  logger.fatal('fatal startup error', { error: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
