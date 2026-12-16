import { config } from '../config/index.js';

type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

const LEVEL_ORDER: Record<LogLevel, number> = {
  fatal: 0,
  error: 1,
  warn: 2,
  info: 3,
  debug: 4,
  trace: 5,
};

const threshold = LEVEL_ORDER[config.LOG_LEVEL];

function write(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
  if (LEVEL_ORDER[level] > threshold) return;
  const entry = {
    level,
    time: new Date().toISOString(),
    msg: message,
    ...meta,
  };
  const line = JSON.stringify(entry);
  if (level === 'fatal' || level === 'error') {
    // eslint-disable-next-line no-console
    console.error(line);
  } else {
    // eslint-disable-next-line no-console
    console.log(line);
  }
}

export const logger = {
  fatal: (msg: string, meta?: Record<string, unknown>) => write('fatal', msg, meta),
  error: (msg: string, meta?: Record<string, unknown>) => write('error', msg, meta),
  warn: (msg: string, meta?: Record<string, unknown>) => write('warn', msg, meta),
  info: (msg: string, meta?: Record<string, unknown>) => write('info', msg, meta),
  debug: (msg: string, meta?: Record<string, unknown>) => write('debug', msg, meta),
  trace: (msg: string, meta?: Record<string, unknown>) => write('trace', msg, meta),
};
