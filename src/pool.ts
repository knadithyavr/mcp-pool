import type { Writable } from 'node:stream';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { CACHEABLE_METHODS, listKey, ServerCache } from './cache.js';
import { effectiveIdleTimeoutMs, specHash, type ServerConfig, type SpawnSpec } from './config.js';
import {
  ErrorCode,
  errorResponse,
  isNotification,
  isRequest,
  isResponse,
  result,
  type RequestId,
  type RpcNotification,
  type RpcRequest,
  type RpcResponse,
} from './jsonrpc.js';
import type { Logger } from './logger.js';
import { Instance, type ExitInfo } from './upstream.js';
import { VERSION } from './version.js';

/** A connected MCP client (one Claude Code session), independent of transport. */
export interface ClientSession {
  readonly id: string;
  /** relatedRequestId ties a message to the client request it belongs to (HTTP streams use it). */
  send(message: object, relatedRequestId?: RequestId): void;
}

interface Pending {
  client: ClientSession;
  clientId: RequestId;
  instance: Instance;
  method: string;
  cacheKey: string | undefined;
  progress: { upstream: string; original: string | number } | undefined;
}

interface ServerToClientRequest {
  instance: Instance;
  upstreamId: RequestId;
  client: ClientSession;
}

export interface PoolOptions {
  name: string;
  config: ServerConfig;
  spec: SpawnSpec;
  log: Logger;
  cacheDir?: string;
  stderrSink?: Writable;
  reapIntervalMs?: number;
}

export interface InstanceStatus {
  id: number;
  pid: number | undefined;
  state: string;
  inflight: number;
  owner: string | undefined;
  retiring: boolean;
  startedAt: number;
  readyAt: number | undefined;
  lastActivity: number;
}

export interface PoolStatus {
  name: string;
  description: string | undefined;
  mode: ServerConfig['mode'];
  enabled: boolean;
  sessions: number;
  cached: boolean;
  instances: InstanceStatus[];
  consecutiveFailures: number;
  lastError: string | undefined;
  stats: PoolStats;
}

export interface PoolStats {
  requests: number;
  cacheHits: number;
  errors: number;
  starts: number;
  crashes: number;
}

const LIST_NOTIFICATION: Record<string, string> = {
  'tools/list': 'notifications/tools/list_changed',
  'prompts/list': 'notifications/prompts/list_changed',
  'resources/list': 'notifications/resources/list_changed',
  'resources/templates/list': 'notifications/resources/list_changed',
};
const STABLE_UPTIME_MS = 60_000;
const CRASH_WINDOW_MS = 30_000;
const REFRESH_TIMEOUT_MS = 30_000;

/**
 * Routes MCP traffic from many client sessions to the processes of one configured server.
 *
 * Responsibilities: answering initialize/list requests from cache, starting processes on
 * demand, rewriting request ids and progress tokens so sessions never collide, scaling out
 * in shared mode, stopping idle processes, and restarting crashed ones with backoff.
 */
export class ServerPool {
  readonly name: string;
  config: ServerConfig;
  spec: SpawnSpec;
  cache: ServerCache;
  readonly instances: Instance[] = [];

  private readonly log: Logger;
  private readonly cacheDir: string | undefined;
  private readonly stderrSink: Writable | undefined;
  private readonly clients = new Map<string, ClientSession>();
  private readonly clientInit = new Map<string, Record<string, unknown>>();
  private readonly pending = new Map<number, Pending>();
  private readonly pendingByClient = new Map<string, number>();
  private readonly waiting = new Map<string, { cancelled: boolean }>();
  private readonly progress = new Map<string, Pending>();
  private readonly serverRequests = new Map<string, ServerToClientRequest>();
  private readonly starting = new Map<Instance, Promise<Instance>>();
  private sharedInit: Record<string, unknown> | undefined;
  private nextUpstreamId = 1;
  private nextServerRequestId = 1;
  private consecutiveFailures = 0;
  private nextStartAt = 0;
  private lastError: string | undefined;
  private closed = false;
  private readonly reaper: NodeJS.Timeout;
  readonly stats: PoolStats = { requests: 0, cacheHits: 0, errors: 0, starts: 0, crashes: 0 };

  constructor(options: PoolOptions) {
    this.name = options.name;
    this.config = options.config;
    this.spec = options.spec;
    this.log = options.log.child({ server: options.name });
    this.cacheDir = options.cacheDir;
    this.stderrSink = options.stderrSink;
    this.cache = new ServerCache(this.cacheDir, this.name, specHash(this.spec));
    this.reaper = setInterval(() => this.reap(), options.reapIntervalMs ?? 5000);
    this.reaper.unref();
    this.ensureMinInstances();
  }

  // ---------------------------------------------------------------- sessions

  attach(client: ClientSession): void {
    this.clients.set(client.id, client);
  }

  detach(client: ClientSession): void {
    if (!this.clients.delete(client.id)) return;
    this.clientInit.delete(client.id);
    for (const [upstreamId, p] of this.pending) {
      if (p.client.id !== client.id) continue;
      p.instance.send({
        jsonrpc: '2.0',
        method: 'notifications/cancelled',
        params: { requestId: upstreamId },
      });
      this.finishPending(upstreamId, p);
    }
    for (const [proxyId, sr] of this.serverRequests) {
      if (sr.client.id !== client.id) continue;
      sr.instance.send(errorResponse(sr.upstreamId, ErrorCode.InternalError, 'client session ended'));
      this.serverRequests.delete(proxyId);
    }
    if (this.config.mode === 'per-session') {
      for (const inst of this.instances.filter((i) => i.owner === client.id))
        void this.stopInstance(inst, 'session ended');
    }
  }

  get sessionCount(): number {
    return this.clients.size;
  }

  // ---------------------------------------------------------------- client → server

  async handleClientMessage(client: ClientSession, message: Record<string, unknown>): Promise<void> {
    if (isRequest(message)) return this.onClientRequest(client, message);
    if (isNotification(message)) return this.onClientNotification(client, message);
    if (isResponse(message)) return this.onClientResponse(client, message);
    this.log.debug('ignoring malformed client message');
  }

  private async onClientRequest(client: ClientSession, req: RpcRequest): Promise<void> {
    switch (req.method) {
      case 'ping':
        client.send(result(req.id, {}), req.id);
        return;
      case 'initialize':
        return this.onInitialize(client, req);
      case 'logging/setLevel':
        if (this.config.mode === 'shared') {
          // One session must not change the log level seen by every other session.
          client.send(result(req.id, {}), req.id);
          return;
        }
        break;
    }
    let cacheKey: string | undefined;
    if (CACHEABLE_METHODS.has(req.method)) {
      cacheKey = listKey(req.method, req.params);
      const cached = this.cache.getList(cacheKey);
      if (cached) {
        this.stats.cacheHits++;
        client.send(result(req.id, cached), req.id);
        return;
      }
    }
    await this.forward(client, req, cacheKey);
  }

  private async onInitialize(client: ClientSession, req: RpcRequest): Promise<void> {
    this.clientInit.set(client.id, req.params ?? {});
    this.sharedInit ??= req.params;
    const cached = this.cache.initialize;
    if (cached) {
      this.stats.cacheHits++;
      client.send(result(req.id, cached), req.id);
      return;
    }
    try {
      const inst = await this.acquire(client);
      client.send(result(req.id, inst.initializeResult ?? {}), req.id);
    } catch (err) {
      this.stats.errors++;
      client.send(this.unavailable(req.id, err), req.id);
    }
  }

  private async forward(client: ClientSession, req: RpcRequest, cacheKey: string | undefined): Promise<void> {
    this.stats.requests++;
    const key = clientKey(client, req.id);
    const wait = { cancelled: false };
    this.waiting.set(key, wait);
    let inst: Instance;
    try {
      inst = await this.acquire(client);
    } catch (err) {
      this.stats.errors++;
      if (!wait.cancelled) client.send(this.unavailable(req.id, err), req.id);
      return;
    } finally {
      this.waiting.delete(key);
    }
    if (wait.cancelled || !this.clients.has(client.id)) return;

    const upstreamId = this.nextUpstreamId++;
    const pending: Pending = {
      client,
      clientId: req.id,
      instance: inst,
      method: req.method,
      cacheKey,
      progress: undefined,
    };
    const outgoing: Record<string, unknown> = { ...req, id: upstreamId };
    const meta = req.params?._meta as Record<string, unknown> | undefined;
    const token = meta?.progressToken;
    if (typeof token === 'string' || typeof token === 'number') {
      pending.progress = { upstream: `mcp-pool-p${upstreamId}`, original: token };
      outgoing.params = { ...req.params, _meta: { ...meta, progressToken: pending.progress.upstream } };
      this.progress.set(pending.progress.upstream, pending);
    }
    this.pending.set(upstreamId, pending);
    this.pendingByClient.set(key, upstreamId);
    inst.inflight++;
    inst.lastActivity = Date.now();
    if (!inst.send(outgoing)) {
      this.finishPending(upstreamId, pending);
      this.stats.errors++;
      client.send(this.unavailable(req.id, new Error('process is not running')), req.id);
    }
  }

  private onClientNotification(client: ClientSession, note: RpcNotification): void {
    switch (note.method) {
      case 'notifications/initialized':
        return; // mcp-pool performed the handshake with the process itself.
      case 'notifications/cancelled': {
        const requestId = note.params?.requestId as RequestId | undefined;
        if (requestId === undefined) return;
        const key = clientKey(client, requestId);
        const wait = this.waiting.get(key);
        if (wait) {
          wait.cancelled = true;
          return;
        }
        const upstreamId = this.pendingByClient.get(key);
        const p = upstreamId === undefined ? undefined : this.pending.get(upstreamId);
        if (upstreamId === undefined || !p) return;
        p.instance.send({ ...note, params: { ...note.params, requestId: upstreamId } });
        // The server may never answer a cancelled request; stop counting it as in flight.
        this.finishPending(upstreamId, p);
        return;
      }
    }
    if (this.config.mode === 'per-session') {
      const inst = this.instances.find((i) => i.owner === client.id && i.state === 'ready');
      inst?.send(note);
    } else {
      this.log.debug('dropping client notification in shared mode', { method: note.method });
    }
  }

  private onClientResponse(client: ClientSession, res: RpcResponse): void {
    const sr = this.serverRequests.get(String(res.id));
    if (!sr || sr.client.id !== client.id) return;
    this.serverRequests.delete(String(res.id));
    sr.instance.send({ ...res, id: sr.upstreamId });
  }

  // ---------------------------------------------------------------- server → client

  private onInstanceMessage(inst: Instance, message: Record<string, unknown>): void {
    if (isResponse(message)) {
      const p = typeof message.id === 'number' ? this.pending.get(message.id) : undefined;
      if (!p) return; // Late answer to a cancelled request.
      this.finishPending(message.id as number, p);
      if (p.cacheKey && message.result) this.cache.setList(p.cacheKey, message.result);
      if (this.clients.has(p.client.id)) p.client.send({ ...message, id: p.clientId }, p.clientId);
      return;
    }
    if (isRequest(message)) return this.onServerRequest(inst, message);
    if (isNotification(message)) return this.onServerNotification(inst, message);
  }

  private onServerNotification(inst: Instance, note: RpcNotification): void {
    const params = note.params ?? {};
    if (note.method === 'notifications/progress') {
      const p = this.progress.get(String(params.progressToken));
      if (p)
        p.client.send({ ...note, params: { ...params, progressToken: p.progress!.original } }, p.clientId);
      return;
    }
    if (note.method === 'notifications/cancelled') {
      for (const [proxyId, sr] of this.serverRequests) {
        if (sr.instance !== inst || sr.upstreamId !== params.requestId) continue;
        this.serverRequests.delete(proxyId);
        sr.client.send({ ...note, params: { ...params, requestId: proxyId } });
      }
      return;
    }
    if (this.cache.invalidateFor(note.method)) {
      this.broadcast(inst, note);
      return;
    }
    if (note.method === 'notifications/message' && this.config.mode === 'shared') {
      this.log.debug('dropped server log message (shared mode)', { level: params.level });
      return;
    }
    this.broadcast(inst, note);
  }

  private onServerRequest(inst: Instance, req: RpcRequest): void {
    if (req.method === 'ping') {
      inst.send(result(req.id, {}));
      return;
    }
    // Route to the session this request belongs to: the owner in per-session mode, or the
    // only session with work in flight on this process in shared mode.
    let target: ClientSession | undefined;
    if (inst.owner) {
      target = this.clients.get(inst.owner);
    } else {
      const busy = new Set(
        [...this.pending.values()].filter((p) => p.instance === inst).map((p) => p.client),
      );
      if (busy.size === 1) target = [...busy][0];
    }
    if (!target) {
      inst.send(
        errorResponse(
          req.id,
          ErrorCode.MethodNotFound,
          `mcp-pool cannot route "${req.method}": no single client session owns this request`,
        ),
      );
      return;
    }
    const proxyId = `mcp-pool-s${this.nextServerRequestId++}`;
    this.serverRequests.set(proxyId, { instance: inst, upstreamId: req.id, client: target });
    const related = [...this.pending.values()].find(
      (p) => p.instance === inst && p.client === target,
    )?.clientId;
    target.send({ ...req, id: proxyId }, related);
  }

  private broadcast(inst: Instance, note: RpcNotification): void {
    if (inst.owner) {
      this.clients.get(inst.owner)?.send(note);
      return;
    }
    for (const client of this.clients.values()) client.send(note);
  }

  // ---------------------------------------------------------------- process management

  /** Returns a ready process for this client's next request, starting one if needed. */
  private async acquire(client: ClientSession): Promise<Instance> {
    if (this.closed) throw new Error('mcp-pool is shutting down');
    const live = this.instances.filter((i) => !i.retiring && (i.state === 'ready' || i.state === 'starting'));

    if (this.config.mode === 'per-session') {
      const own = live.find((i) => i.owner === client.id);
      if (own?.state === 'ready') return own;
      if (own) return this.starting.get(own)!;
      return this.spawn(client.id);
    }

    const ready = live.filter((i) => i.state === 'ready').sort((a, b) => a.inflight - b.inflight);
    const startingOne = live.find((i) => i.state === 'starting');
    const best = ready[0];
    if (best) {
      if (best.inflight >= this.config.scaleUpAt && live.length < this.config.maxInstances && !startingOne) {
        this.log.info('scaling up', { busy: best.inflight, instances: live.length + 1 });
        this.spawn(undefined).catch(() => {});
      }
      return best;
    }
    if (startingOne) return this.starting.get(startingOne)!;
    return this.spawn(undefined);
  }

  private spawn(owner: string | undefined): Promise<Instance> {
    const now = Date.now();
    if (now < this.nextStartAt) {
      const secs = Math.ceil((this.nextStartAt - now) / 1000);
      return Promise.reject(
        new Error(`restarting too often; next attempt in ${secs}s. Last error: ${this.lastError}`),
      );
    }
    const inst = new Instance(this.spec, this.log, this.stderrSink);
    inst.owner = owner;
    this.instances.push(inst);
    this.stats.starts++;
    inst.on('message', (m) => this.onInstanceMessage(inst, m));
    inst.on('exit', (info) => this.onInstanceExit(inst, info));

    const promise = inst
      .start(this.initParams(owner), this.config.startupTimeoutSec * 1000)
      .then((initResult) => {
        this.cache.setInitialize(initResult);
        this.lastError = undefined;
        void this.refreshLists(inst);
        return inst;
      })
      .catch(async (err: Error) => {
        const stderr = inst.stderrSummary;
        this.recordFailure(`${err.message}${stderr ? `\n${stderr}` : ''}`);
        await inst.stop(500).catch(() => {});
        this.remove(inst);
        throw new Error(this.lastError);
      })
      .finally(() => this.starting.delete(inst));
    this.starting.set(inst, promise);
    return promise;
  }

  private initParams(owner: string | undefined): Record<string, unknown> {
    const base = (owner ? this.clientInit.get(owner) : this.sharedInit) ?? {};
    const caps = (base.capabilities ?? {}) as Record<string, unknown>;
    // Roots describe one session's workspace; a shared process must not inherit them.
    const capabilities = owner ? caps : pick(caps, ['sampling', 'elicitation']);
    return {
      protocolVersion: base.protocolVersion ?? LATEST_PROTOCOL_VERSION,
      capabilities,
      clientInfo: base.clientInfo ?? { name: 'mcp-pool', version: VERSION },
    };
  }

  /** After a (re)start, re-reads cached lists and tells sessions if they changed. */
  private async refreshLists(inst: Instance): Promise<void> {
    for (const key of this.cache.listKeys()) {
      if (key.includes(' ')) continue; // Paginated pages are refreshed by clients on demand.
      try {
        const res = await inst.request(key, undefined, REFRESH_TIMEOUT_MS);
        if (res.result && this.cache.setList(key, res.result)) {
          const method = LIST_NOTIFICATION[key];
          if (method) this.broadcast(inst, { jsonrpc: '2.0', method });
        }
      } catch {
        return;
      }
    }
  }

  private onInstanceExit(inst: Instance, info: ExitInfo): void {
    this.remove(inst);
    for (const [upstreamId, p] of this.pending) {
      if (p.instance !== inst) continue;
      this.finishPending(upstreamId, p);
      this.stats.errors++;
      p.client.send(
        errorResponse(
          p.clientId,
          ErrorCode.ServerUnavailable,
          `${this.name} exited while handling the request (${inst.describeExit()}); it restarts on the next request` +
            (inst.stderrSummary ? `\n${inst.stderrSummary}` : ''),
        ),
        p.clientId,
      );
    }
    for (const [proxyId, sr] of this.serverRequests)
      if (sr.instance === inst) this.serverRequests.delete(proxyId);
    if (info.expected || inst.readyAt === undefined) return; // Start failures are counted in spawn().
    this.stats.crashes++;
    const uptime = Date.now() - inst.readyAt;
    if (uptime >= STABLE_UPTIME_MS) this.consecutiveFailures = 0;
    if (uptime < CRASH_WINDOW_MS)
      this.recordFailure(`crashed after ${Math.round(uptime / 1000)}s (${inst.describeExit()})`);
    setTimeout(() => this.ensureMinInstances(), Math.max(0, this.nextStartAt - Date.now())).unref();
  }

  private recordFailure(message: string): void {
    this.consecutiveFailures++;
    this.lastError = message;
    const n = this.consecutiveFailures;
    const delay = n <= 1 ? 0 : Math.min(60_000, 1000 * 2 ** (n - 2));
    this.nextStartAt = Date.now() + delay;
    this.log.warn('server failure', { consecutiveFailures: n, retryInMs: delay, error: message });
  }

  private reap(): void {
    const idleMs = effectiveIdleTimeoutMs(this.config);
    const now = Date.now();
    for (const inst of [...this.instances]) {
      if (inst.state !== 'ready') continue;
      const busy = inst.inflight > 0 || [...this.serverRequests.values()].some((sr) => sr.instance === inst);
      if (busy) continue;
      if (inst.retiring) {
        void this.stopInstance(inst, 'configuration changed');
        continue;
      }
      if (idleMs === 0 || now - inst.lastActivity < idleMs) continue;
      if (!inst.owner) {
        const liveShared = this.instances.filter((i) => !i.retiring && i.state === 'ready').length;
        if (liveShared <= this.config.minInstances) continue;
      }
      void this.stopInstance(inst, 'idle');
    }
  }

  private ensureMinInstances(): void {
    if (this.closed || !this.config.enabled || this.config.mode !== 'shared') return;
    const live = this.instances.filter(
      (i) => !i.retiring && i.state !== 'stopped' && i.state !== 'stopping',
    ).length;
    for (let i = live; i < this.config.minInstances; i++) this.spawn(undefined).catch(() => {});
  }

  private async stopInstance(inst: Instance, reason: string): Promise<void> {
    this.log.info('stopping process', { instance: inst.id, pid: inst.pid, reason });
    await inst.stop();
  }

  private remove(inst: Instance): void {
    const i = this.instances.indexOf(inst);
    if (i !== -1) this.instances.splice(i, 1);
  }

  private finishPending(upstreamId: number, p: Pending): void {
    if (!this.pending.delete(upstreamId)) return;
    this.pendingByClient.delete(clientKey(p.client, p.clientId));
    if (p.progress) this.progress.delete(p.progress.upstream);
    p.instance.inflight = Math.max(0, p.instance.inflight - 1);
    p.instance.lastActivity = Date.now();
  }

  private unavailable(id: RequestId, err: unknown): RpcResponse {
    return errorResponse(
      id,
      ErrorCode.ServerUnavailable,
      `mcp-pool: "${this.name}" is unavailable: ${(err as Error).message}`,
    );
  }

  // ---------------------------------------------------------------- lifecycle

  /** Applies a changed server entry. Running processes finish their work and are replaced. */
  reconfigure(config: ServerConfig, spec: SpawnSpec): void {
    const processChanged = specHash(spec) !== specHash(this.spec) || config.mode !== this.config.mode;
    this.config = config;
    if (processChanged) {
      this.spec = spec;
      this.cache = new ServerCache(this.cacheDir, this.name, specHash(spec));
      for (const inst of this.instances) inst.retiring = true;
      this.consecutiveFailures = 0;
      this.nextStartAt = 0;
      this.log.info('configuration changed; replacing processes');
    }
    this.ensureMinInstances();
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    clearInterval(this.reaper);
    await Promise.all(this.instances.map((i) => i.stop().catch(() => {})));
  }

  status(): PoolStatus {
    return {
      name: this.name,
      description: this.config.description,
      mode: this.config.mode,
      enabled: this.config.enabled,
      sessions: this.clients.size,
      cached: this.cache.hasEntries,
      instances: this.instances.map((i) => ({
        id: i.id,
        pid: i.pid,
        state: i.state,
        inflight: i.inflight,
        owner: i.owner,
        retiring: i.retiring,
        startedAt: i.startedAt,
        readyAt: i.readyAt,
        lastActivity: i.lastActivity,
      })),
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
      stats: { ...this.stats },
    };
  }
}

function clientKey(client: ClientSession, id: RequestId): string {
  return `${client.id}\u0000${typeof id}:${String(id)}`;
}

function pick(obj: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([k]) => keys.includes(k)));
}
