import type { Request, Response } from 'express';
import mongoose from 'mongoose';
import { sendError, sendSuccess } from '../lib/apiResponse.js';

export function health(_req: Request, res: Response): void {
  sendSuccess(res, {
    status: 'ok',
    uptime: Math.round(process.uptime()),
    db: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
  });
}

// UNQU-1001: readiness probe — 503 while MongoDB is unreachable so a load
// balancer/orchestrator never routes traffic to a DB-less instance.
// Distinct from liveness (/health), which stays 200 while the process runs.
export function readiness(_req: Request, res: Response): void {
  const dbReady = mongoose.connection.readyState === 1;
  if (!dbReady) {
    sendError(res, 503, 'SERVICE_UNAVAILABLE', 'Database not ready', {
      db: 'disconnected',
    });
    return;
  }
  sendSuccess(res, { status: 'ready', db: 'connected' });
}
