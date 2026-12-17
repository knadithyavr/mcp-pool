import { createWriteStream, mkdirSync, renameSync, statSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_LOG_BYTES = 10 * 1024 * 1024;

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
  close(): Promise<void>;
}

/**
 * Opens an append stream, rotating the file to `<file>.1` first if it is over 10 MiB.
 * Writes are asynchronous and buffered: logging never blocks the event loop with a
 * synchronous open/write/close per line (the failure mode that made other proxies slow
 * on machines with endpoint-security agents).
 */
export function openLogStream(file: string): WriteStream {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    if (statSync(file).size > MAX_LOG_BYTES) renameSync(file, `${file}.1`);
  } catch {
    // File does not exist yet.
  }
  return createWriteStream(file, { flags: 'a', mode: 0o600 });
}

export function createLogger(options: {
  level: LogLevel;
  file?: string;
  stderr?: boolean;
  fields?: Record<string, unknown>;
}): Logger {
  const stream = options.file ? openLogStream(options.file) : undefined;
  const min = LEVELS[options.level];

  const make = (base: Record<string, unknown>): Logger => {
    const write = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => {
      if (LEVELS[level] < min) return;
      const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...base, ...fields }) + '\n';
      stream?.write(line);
      if (options.stderr) process.stderr.write(line);
    };
    return {
      debug: (m, f) => write('debug', m, f),
      info: (m, f) => write('info', m, f),
      warn: (m, f) => write('warn', m, f),
      error: (m, f) => write('error', m, f),
      child: (fields) => make({ ...base, ...fields }),
      close: () => new Promise<void>((resolve) => (stream ? stream.end(resolve) : resolve())),
    };
  };
  return make(options.fields ?? {});
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
  close: async () => {},
};
