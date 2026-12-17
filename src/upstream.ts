import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Writable } from 'node:stream';
import type { SpawnSpec } from './config.js';
import { isResponse, type RequestId, type RpcResponse } from './jsonrpc.js';
import type { Logger } from './logger.js';

export type InstanceState = 'starting' | 'ready' | 'stopping' | 'stopped';

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** True when mcp-pool asked the process to stop. */
  expected: boolean;
}

const STDERR_TAIL_LINES = 30;
const MAX_LINE_BYTES = 64 * 1024 * 1024;
let nextInstanceId = 1;

/**
 * One child process speaking MCP over stdio (newline-delimited JSON-RPC).
 *
 * The instance owns the initialize handshake and the process lifecycle; routing of
 * client traffic is done by ServerPool, which talks to it through `send()` and the
 * `message` / `exit` events.
 */
export class Instance extends EventEmitter<{
  message: [Record<string, unknown>];
  exit: [ExitInfo];
}> {
  readonly id = nextInstanceId++;
  state: InstanceState = 'starting';
  pid: number | undefined;
  startedAt = Date.now();
  readyAt: number | undefined;
  lastActivity = Date.now();
  /** Requests forwarded by the pool and not yet answered. Maintained by ServerPool. */
  inflight = 0;
  /** Session that owns this instance in per-session mode. */
  owner: string | undefined;
  /** Retiring instances finish their in-flight work but get no new requests (config reload). */
  retiring = false;
  initializeResult: Record<string, unknown> | undefined;

  private child: ChildProcessWithoutNullStreams | undefined;
  private buffer = '';
  private readonly stderrTail: string[] = [];
  private readonly internal = new Map<RequestId, (r: RpcResponse) => void>();
  private nextInternal = 1;
  private exited = false;

  constructor(
    private readonly spec: SpawnSpec,
    private readonly log: Logger,
    private readonly stderrSink?: Writable,
  ) {
    super();
  }

  /** Spawns the process and performs the MCP initialize handshake. */
  async start(initParams: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const child = spawn(this.spec.command, this.spec.args, {
      cwd: this.spec.cwd,
      env: { ...process.env, ...this.spec.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      // Own process group, so wrappers like npx/uv are stopped together with their children.
      detached: process.platform !== 'win32',
      shell: process.platform === 'win32',
      windowsHide: true,
    });
    this.child = child;

    const spawned = new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', (err) => reject(err));
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    child.stderr.on('data', (chunk: Buffer) => this.onStderr(chunk));
    child.stdin.on('error', (err) => this.log.debug('stdin error', { error: err.message }));
    child.on('exit', (code, signal) => this.onExit(code, signal));

    try {
      await spawned;
    } catch (err) {
      // A process that never spawned emits no 'exit'; mark it finished so stop() returns.
      this.state = 'stopped';
      this.exited = true;
      const e = err as NodeJS.ErrnoException;
      const hint = e.code === 'ENOENT' ? ' (command not found; check PATH of the mcp-pool daemon)' : '';
      throw new Error(`cannot start "${this.spec.command}": ${e.message}${hint}`, { cause: err });
    }
    this.pid = child.pid;
    this.log.info('process started', { instance: this.id, pid: this.pid });

    const response = await this.request('initialize', initParams, timeoutMs);
    if (response.error) {
      throw new Error(`initialize failed: ${response.error.message}`);
    }
    this.initializeResult = response.result ?? {};
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    this.state = 'ready';
    this.readyAt = Date.now();
    this.lastActivity = Date.now();
    return this.initializeResult;
  }

  /** Writes one JSON-RPC message to the process. Returns false if it is not running. */
  send(message: object): boolean {
    const stdin = this.child?.stdin;
    if (!stdin || this.exited || !stdin.writable) return false;
    stdin.write(JSON.stringify(message) + '\n');
    return true;
  }

  /** Request issued by mcp-pool itself (initialize, cache refresh), not routed to a client. */
  request(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<RpcResponse> {
    const id = `mcp-pool-${this.nextInternal++}`;
    return new Promise<RpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.internal.delete(id);
        reject(new Error(`no response to ${method} within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.internal.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      const message: Record<string, unknown> = { jsonrpc: '2.0', id, method };
      if (params !== undefined) message.params = params;
      if (!this.send(message)) {
        clearTimeout(timer);
        this.internal.delete(id);
        reject(new Error(`process is not running (${this.describeExit()})`));
      }
    });
  }

  /** Graceful stop: close stdin, then SIGTERM, then SIGKILL (whole process group). */
  async stop(graceMs = 2000): Promise<void> {
    if (this.exited || !this.child) {
      this.state = 'stopped';
      return;
    }
    this.state = 'stopping';
    const done = new Promise<void>((resolve) => this.once('exit', () => resolve()));
    this.child.stdin.end();
    const term = setTimeout(() => this.kill('SIGTERM'), graceMs);
    const kill = setTimeout(() => this.kill('SIGKILL'), graceMs * 2);
    await done;
    clearTimeout(term);
    clearTimeout(kill);
  }

  get stderrSummary(): string {
    return this.stderrTail.slice(-10).join('\n');
  }

  describeExit(): string {
    return this.exitInfo
      ? `exit code ${this.exitInfo.code ?? 'none'}, signal ${this.exitInfo.signal ?? 'none'}`
      : 'not started';
  }

  private exitInfo: ExitInfo | undefined;

  private kill(signal: NodeJS.Signals): void {
    const pid = this.child?.pid;
    if (!pid || this.exited) return;
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
      } else {
        process.kill(-pid, signal);
      }
    } catch {
      try {
        this.child?.kill(signal);
      } catch {
        // Already gone.
      }
    }
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE_BYTES) {
      this.log.error('stdout line exceeds limit; dropping buffer', { instance: this.id });
      this.buffer = '';
      return;
    }
    let index: number;
    while ((index = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim() === '') continue;
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this.log.warn('ignoring non-JSON output on stdout (servers must log to stderr)', {
          instance: this.id,
          bytes: line.length,
        });
        continue;
      }
      if (isResponse(message) && typeof message.id === 'string' && this.internal.has(message.id)) {
        const settle = this.internal.get(message.id)!;
        this.internal.delete(message.id);
        settle(message);
        continue;
      }
      this.emit('message', message);
    }
  }

  private onStderr(chunk: Buffer): void {
    this.stderrSink?.write(chunk);
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim() === '') continue;
      this.stderrTail.push(line.slice(0, 500));
      if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift();
    }
  }

  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    const expected = this.state === 'stopping';
    this.state = 'stopped';
    this.exitInfo = { code, signal, expected };
    for (const [id, settle] of this.internal) {
      settle({
        jsonrpc: '2.0',
        id,
        error: { code: -32001, message: `process exited (${this.describeExit()})` },
      });
    }
    this.internal.clear();
    const fields = { instance: this.id, pid: this.pid, code, signal };
    if (expected) this.log.info('process stopped', fields);
    else this.log.warn('process exited unexpectedly', { ...fields, stderr: this.stderrSummary });
    this.emit('exit', this.exitInfo);
  }
}
