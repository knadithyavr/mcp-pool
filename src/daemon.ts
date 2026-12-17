import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { WriteStream } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadConfig, resolveSpawnSpec, type PoolConfig, type ServerConfig } from './config.js';
import { HttpFrontend, serverPath } from './http.js';
import { createLogger, openLogStream, type Logger } from './logger.js';
import type { PoolPaths } from './paths.js';
import { ServerPool, type PoolStatus } from './pool.js';
import { VERSION } from './version.js';

export interface DaemonOptions {
  paths: PoolPaths;
  /** Also log to stderr (foreground mode). */
  foreground?: boolean;
  /** Overrides daemon.port; 0 picks a free port (tests). */
  port?: number;
  /** Uses this configuration instead of reading config.json (tests). */
  config?: PoolConfig;
  reapIntervalMs?: number;
  /** Install SIGINT/SIGTERM/SIGHUP handlers. */
  handleSignals?: boolean;
}

export interface DaemonStatus {
  version: string;
  pid: number;
  startedAt: number;
  url: string;
  home: string;
  httpSessions: number;
  /** Sessions with a request in the last 15 minutes. */
  activeSessions: number;
  servers: (PoolStatus & { url: string; activeSessions: number })[];
  configErrors: Record<string, string>;
}

export interface ReloadResult {
  added: string[];
  removed: string[];
  changed: string[];
  errors: Record<string, string>;
}

const ACTIVE_WINDOW_MS = 15 * 60 * 1000;

/** The long-running process: owns every ServerPool and the HTTP front end. */
export class Daemon {
  readonly pools = new Map<string, ServerPool>();
  private readonly sinks = new Map<string, WriteStream>();
  private configErrors: Record<string, string> = {};
  private http: HttpFrontend | undefined;
  private log: Logger;
  private config: PoolConfig;
  private port = 0;
  private readonly startedAt = Date.now();
  private stopping: Promise<void> | undefined;
  private resolveStopped!: () => void;
  /** Settles once the daemon has fully stopped (via signal, API or stop()). */
  readonly stopped = new Promise<void>((resolve) => (this.resolveStopped = resolve));
  private readonly signalHandlers: [NodeJS.Signals, () => void][] = [];

  constructor(private readonly options: DaemonOptions) {
    this.config = options.config ?? loadConfig(options.paths.config);
    this.log = createLogger({
      level: this.config.daemon.logLevel,
      file: options.paths.daemonLog,
      stderr: options.foreground ?? false,
    });
  }

  async start(): Promise<number> {
    const { paths } = this.options;
    mkdirSync(paths.home, { recursive: true, mode: 0o700 });
    acquirePidLock(paths.pidFile);
    try {
      const token = ensureToken(paths.token);
      for (const [name, server] of Object.entries(this.config.servers)) this.addPool(name, server);
      this.http = new HttpFrontend({
        host: this.config.daemon.host,
        port: this.options.port ?? this.config.daemon.port,
        token,
        pools: this.pools,
        log: this.log,
        sessionTtlMs: this.config.daemon.sessionTtlHours * 3600 * 1000,
        control: {
          status: () => this.status(),
          reload: () => this.reload(),
          shutdown: () => void this.stop(),
        },
      });
      this.port = await this.http.listen();
    } catch (err) {
      await this.stop();
      const e = err as NodeJS.ErrnoException;
      if (e.code === 'EADDRINUSE') {
        throw new Error(`port ${this.config.daemon.port} is in use; set daemon.port in ${paths.config}`, {
          cause: err,
        });
      }
      throw err;
    }
    process.title = 'mcp-pool-daemon';
    if (this.options.handleSignals) this.installSignalHandlers();
    this.log.info('daemon started', {
      version: VERSION,
      pid: process.pid,
      url: this.baseUrl,
      servers: this.pools.size,
    });
    return this.port;
  }

  get baseUrl(): string {
    const host = this.config.daemon.host === '::1' ? '[::1]' : this.config.daemon.host;
    return `http://${host}:${this.port}`;
  }

  /** Re-reads config.json and applies the difference without dropping unaffected servers. */
  async reload(): Promise<ReloadResult> {
    const outcome: ReloadResult = { added: [], removed: [], changed: [], errors: {} };
    let next: PoolConfig;
    try {
      next = loadConfig(this.options.paths.config);
    } catch (err) {
      outcome.errors['config'] = (err as Error).message;
      return outcome;
    }
    this.configErrors = {};
    for (const [name, pool] of [...this.pools]) {
      const entry = next.servers[name];
      if (entry && entry.enabled) continue;
      this.pools.delete(name);
      await this.http?.closeSessionsFor(pool);
      await pool.shutdown();
      outcome.removed.push(name);
    }
    for (const [name, server] of Object.entries(next.servers)) {
      const existing = this.pools.get(name);
      if (!existing) {
        if (this.addPool(name, server)) outcome.added.push(name);
        continue;
      }
      try {
        const spec = resolveSpawnSpec(name, server, process.env);
        if (
          JSON.stringify(existing.config) !== JSON.stringify(server) ||
          JSON.stringify(spec) !== JSON.stringify(existing.spec)
        ) {
          existing.reconfigure(server, spec);
          outcome.changed.push(name);
        }
      } catch (err) {
        this.configErrors[name] = (err as Error).message;
      }
    }
    Object.assign(outcome.errors, this.configErrors);
    this.config = next;
    this.log.info('configuration reloaded', { ...outcome });
    return outcome;
  }

  status(): DaemonStatus {
    return {
      version: VERSION,
      pid: process.pid,
      startedAt: this.startedAt,
      url: this.baseUrl,
      home: this.options.paths.home,
      httpSessions: this.http?.sessionCount ?? 0,
      activeSessions: this.http?.activeSessions(ACTIVE_WINDOW_MS) ?? 0,
      servers: [...this.pools.values()].map((p) => ({
        ...p.status(),
        url: this.baseUrl + serverPath(p.name),
        activeSessions: this.http?.activeSessions(ACTIVE_WINDOW_MS, p) ?? 0,
      })),
      configErrors: this.configErrors,
    };
  }

  stop(): Promise<void> {
    this.stopping ??= (async () => {
      this.log.info('daemon stopping');
      for (const [signal, handler] of this.signalHandlers) process.off(signal, handler);
      await this.http?.close().catch(() => {});
      await Promise.all([...this.pools.values()].map((p) => p.shutdown()));
      for (const sink of this.sinks.values()) sink.end();
      releasePidLock(this.options.paths.pidFile);
      await this.log.close();
      this.resolveStopped();
    })();
    return this.stopping;
  }

  private addPool(name: string, server: ServerConfig): boolean {
    if (!server.enabled) return false;
    try {
      const spec = resolveSpawnSpec(name, server, process.env);
      let sink = this.sinks.get(name);
      if (!sink) {
        sink = openLogStream(join(this.options.paths.serverLogsDir, `${name}.log`));
        this.sinks.set(name, sink);
      }
      const pool = new ServerPool({
        name,
        config: server,
        spec,
        log: this.log,
        cacheDir: this.options.paths.cacheDir,
        stderrSink: sink,
        ...(this.options.reapIntervalMs ? { reapIntervalMs: this.options.reapIntervalMs } : {}),
      });
      this.pools.set(name, pool);
      return true;
    } catch (err) {
      this.configErrors[name] = (err as Error).message;
      this.log.error('cannot configure server', { server: name, error: (err as Error).message });
      return false;
    }
  }

  private installSignalHandlers(): void {
    const stop = () => void this.stop();
    const reload = () => void this.reload();
    for (const [signal, handler] of [
      ['SIGINT', stop],
      ['SIGTERM', stop],
      ['SIGHUP', reload],
    ] as [NodeJS.Signals, () => void][]) {
      process.on(signal, handler);
      this.signalHandlers.push([signal, handler]);
    }
  }
}

/** Reads the bearer token, creating a random one (0600) on first use. */
export function ensureToken(file: string): string {
  if (existsSync(file)) {
    if (process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600);
    const token = readFileSync(file, 'utf8').trim();
    if (token.length >= 32) return token;
  }
  const token = randomBytes(32).toString('base64url');
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, token + '\n', { mode: 0o600 });
  return token;
}

function acquirePidLock(file: string): void {
  try {
    writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  }
  const pid = Number(readFileSync(file, 'utf8').trim());
  if (pid && pid !== process.pid && isAlive(pid)) {
    throw new Error(`mcp-pool daemon is already running (pid ${pid})`);
  }
  writeFileSync(file, String(process.pid), { mode: 0o600 });
}

function releasePidLock(file: string): void {
  try {
    if (Number(readFileSync(file, 'utf8').trim()) === process.pid) rmSync(file);
  } catch {
    // Already removed.
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
