import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { PoolConfig } from './config.js';
import { ensureToken, isAlive } from './daemon.js';
import type { DaemonStatus, ReloadResult } from './daemon.js';
import type { PoolPaths } from './paths.js';

export interface Endpoint {
  baseUrl: string;
  token: string;
}

export function endpoint(paths: PoolPaths, config: PoolConfig): Endpoint {
  const host = config.daemon.host === '::1' ? '[::1]' : config.daemon.host;
  return { baseUrl: `http://${host}:${config.daemon.port}`, token: ensureToken(paths.token) };
}

export async function isHealthy(baseUrl: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return false;
    return ((await res.json()) as { service?: string }).service === 'mcp-pool';
  } catch {
    return false;
  }
}

export class DaemonNotRunning extends Error {
  constructor(baseUrl: string) {
    super(`mcp-pool daemon is not running at ${baseUrl} (start it with \`mcp-pool start\`)`);
  }
}

async function api<T>(ep: Endpoint, method: 'GET' | 'POST', path: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(ep.baseUrl + path, {
      method,
      headers: { authorization: `Bearer ${ep.token}` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new DaemonNotRunning(ep.baseUrl);
  }
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(`daemon returned ${res.status}: ${body.error ?? 'unknown error'}`);
  return body;
}

export const getStatus = (ep: Endpoint) => api<DaemonStatus>(ep, 'GET', '/api/status');
export const reloadDaemon = (ep: Endpoint) => api<ReloadResult>(ep, 'POST', '/api/reload');
export const shutdownDaemon = (ep: Endpoint) => api<{ stopping: boolean }>(ep, 'POST', '/api/shutdown');

/** Path of the CLI entry point, used to launch the daemon in the background or as a service. */
export function cliPath(): string {
  return fileURLToPath(new URL('./cli.js', import.meta.url));
}

/** Starts the daemon as a detached background process and waits until it answers. */
export async function startInBackground(paths: PoolPaths, ep: Endpoint, timeoutMs = 15_000): Promise<void> {
  if (await isHealthy(ep.baseUrl)) return;
  mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
  const out = openSync(`${paths.logsDir}/daemon.stdout.log`, 'a', 0o600);
  const child = spawn(process.execPath, [cliPath(), 'daemon'], {
    detached: true,
    stdio: ['ignore', out, out],
    env: process.env,
    windowsHide: true,
  });
  child.unref();
  closeSync(out);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isHealthy(ep.baseUrl, 500)) return;
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `daemon did not start; recent log output:\n${tail(`${paths.logsDir}/daemon.stdout.log`, 15)}`,
  );
}

/** Waits until the daemon has exited: HTTP is down and the pid file is released. */
export async function waitUntilStopped(
  paths: PoolPaths,
  baseUrl: string,
  timeoutMs = 15_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isHealthy(baseUrl, 300)) && !daemonPid(paths)) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

/** Pid of a live daemon according to the pid file, if any. */
export function daemonPid(paths: PoolPaths): number | undefined {
  if (!existsSync(paths.pidFile)) return undefined;
  const pid = Number(readFileSync(paths.pidFile, 'utf8').trim());
  return pid && isAlive(pid) ? pid : undefined;
}

/** Last `lines` lines of a file (reads at most the final 256 KiB). */
export function tail(file: string, lines: number): string {
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - 256 * 1024);
    const text = readFileSync(file).subarray(start).toString('utf8');
    return text.trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '(no log output)';
  }
}
