import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';

const here = dirname(fileURLToPath(import.meta.url));
const stateFile = join(here, '.e2e-state.json');

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already dead */
    }
  }
}

export default async function globalTeardown(): Promise<void> {
  if (existsSync(stateFile)) {
    const state = JSON.parse(readFileSync(stateFile, 'utf8')) as {
      backendPid?: number;
      clientPid?: number;
    };
    killTree(state.clientPid);
    killTree(state.backendPid);
  }
  const replSet = (globalThis as Record<string, unknown>).__e2eReplSet as
    | MongoMemoryReplSet
    | undefined;
  if (replSet) await replSet.stop();
}
