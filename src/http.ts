import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { Logger } from './logger.js';
import type { ClientSession, ServerPool } from './pool.js';

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const SESSION_SWEEP_MS = 10 * 60 * 1000;

export interface ControlHandlers {
  status(): unknown;
  reload(): unknown;
  shutdown(): void;
}

export interface HttpFrontendOptions {
  host: string;
  port: number;
  token: string;
  pools: Map<string, ServerPool>;
  control: ControlHandlers;
  log: Logger;
  sessionTtlMs: number;
}

interface HttpSession {
  transport: StreamableHTTPServerTransport;
  client: ClientSession;
  pool: ServerPool;
  lastSeen: number;
}

/** URL path at which a pooled server is exposed. */
export function serverPath(name: string): string {
  return `/s/${encodeURIComponent(name)}/mcp`;
}

/**
 * Serves every pooled server over MCP Streamable HTTP on a loopback port, plus a small
 * control API. Each MCP session (one per client connection) becomes a ClientSession of
 * the matching ServerPool.
 */
export class HttpFrontend {
  private readonly server: Server;
  private readonly sessions = new Map<string, HttpSession>();
  private readonly sweeper: NodeJS.Timeout;
  private readonly token: Buffer;
  private port = 0;

  constructor(private readonly options: HttpFrontendOptions) {
    this.token = Buffer.from(options.token);
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((err: Error) => {
        options.log.error('request failed', { url: req.url, error: err.message });
        if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
        else res.end();
      });
    });
    this.sweeper = setInterval(() => this.sweepSessions(), SESSION_SWEEP_MS);
    this.sweeper.unref();
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.options.port, this.options.host, () => {
        this.server.off('error', reject);
        this.port = (this.server.address() as AddressInfo).port;
        resolve(this.port);
      });
    });
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  /**
   * Sessions that sent a request within `windowMs`. MCP clients rarely close their HTTP
   * session on exit (Claude Code does not), so the total only shrinks at the session TTL.
   */
  activeSessions(windowMs: number, pool?: ServerPool): number {
    const cutoff = Date.now() - windowMs;
    let n = 0;
    for (const s of this.sessions.values()) if (s.lastSeen >= cutoff && (!pool || s.pool === pool)) n++;
    return n;
  }

  /** Ends the HTTP sessions of a server that was removed from the configuration. */
  async closeSessionsFor(pool: ServerPool): Promise<void> {
    await Promise.all(
      [...this.sessions.values()]
        .filter((s) => s.pool === pool)
        .map((s) => s.transport.close().catch(() => {})),
    );
  }

  async close(): Promise<void> {
    clearInterval(this.sweeper);
    await Promise.all([...this.sessions.values()].map((s) => s.transport.close().catch(() => {})));
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.server.closeAllConnections();
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');

    // DNS-rebinding protection: only loopback Host headers, and no foreign browser Origin.
    if (!this.isAllowedHost(req.headers.host) || !this.isAllowedOrigin(req.headers.origin)) {
      sendJson(res, 403, { error: 'forbidden host or origin' });
      return;
    }
    if (url.pathname === '/healthz') {
      sendJson(res, 200, { ok: true, service: 'mcp-pool' });
      return;
    }
    if (!this.isAuthorized(req.headers.authorization)) {
      // 403 rather than 401: a 401 makes MCP clients start an OAuth flow this server does not offer.
      sendJson(res, 403, { error: 'missing or invalid bearer token (see `mcp-pool token`)' });
      return;
    }

    const match = /^\/s\/([^/]+)\/mcp\/?$/.exec(url.pathname);
    if (match) return this.handleMcp(decodeURIComponent(match[1]!), req, res);

    if (url.pathname === '/api/status' && req.method === 'GET') {
      sendJson(res, 200, this.options.control.status());
      return;
    }
    if (url.pathname === '/api/reload' && req.method === 'POST') {
      sendJson(res, 200, await this.options.control.reload());
      return;
    }
    if (url.pathname === '/api/shutdown' && req.method === 'POST') {
      sendJson(res, 202, { stopping: true });
      setImmediate(() => this.options.control.shutdown());
      return;
    }
    sendJson(res, 404, { error: 'not found' });
  }

  private async handleMcp(name: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pool = this.options.pools.get(name);
    if (!pool) {
      sendJson(res, 404, { error: `no pooled MCP server named "${name}" (see \`mcp-pool status\`)` });
      return;
    }

    const sessionId = header(req, 'mcp-session-id');
    if (sessionId) {
      const session = this.sessions.get(sessionId);
      if (!session || session.pool !== pool) {
        // Per the MCP spec, 404 tells the client to start a new session (e.g. after a daemon restart).
        sendJson(res, 404, rpcError('Session not found'));
        return;
      }
      session.lastSeen = Date.now();
      await session.transport.handleRequest(req, res);
      return;
    }

    if (req.method !== 'POST') {
      sendJson(res, 400, rpcError('Bad Request: Mcp-Session-Id header is required'));
      return;
    }
    const body = await readJson(req);
    if (body === undefined) {
      sendJson(res, 400, rpcError('Parse error'));
      return;
    }
    const messages = Array.isArray(body) ? body : [body];
    if (!messages.some((m) => (m as { method?: unknown })?.method === 'initialize')) {
      sendJson(res, 400, rpcError('Bad Request: no valid session; send initialize first'));
      return;
    }
    await this.openSession(pool, req, res, body);
  }

  private async openSession(
    pool: ServerPool,
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
  ): Promise<void> {
    const id = randomUUID();
    const log = this.options.log.child({ server: pool.name, session: id.slice(0, 8) });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      onsessioninitialized: () => {
        this.sessions.set(id, { transport, client, pool, lastSeen: Date.now() });
        log.info('session opened', { sessions: pool.sessionCount });
      },
    });
    const client: ClientSession = {
      id,
      send: (message, relatedRequestId) => {
        transport
          .send(message as JSONRPCMessage, relatedRequestId === undefined ? undefined : { relatedRequestId })
          .catch((err: Error) => log.debug('send failed', { error: err.message }));
      },
    };
    transport.onmessage = (message) => {
      const s = this.sessions.get(id);
      if (s) s.lastSeen = Date.now();
      pool
        .handleClientMessage(client, message as unknown as Record<string, unknown>)
        .catch((err: Error) => log.error('message handling failed', { error: err.message }));
    };
    transport.onclose = () => {
      if (this.sessions.delete(id)) log.info('session closed');
      pool.detach(client);
    };
    pool.attach(client);
    await transport.start();
    await transport.handleRequest(req, res, body);
    if (!this.sessions.has(id)) pool.detach(client); // initialize was rejected
  }

  private sweepSessions(): void {
    const cutoff = Date.now() - this.options.sessionTtlMs;
    for (const s of this.sessions.values()) if (s.lastSeen < cutoff) void s.transport.close().catch(() => {});
  }

  private isAuthorized(value: string | undefined): boolean {
    const presented = Buffer.from(/^Bearer\s+(.+)$/i.exec(value ?? '')?.[1]?.trim() ?? '');
    return presented.length === this.token.length && timingSafeEqual(presented, this.token);
  }

  private isAllowedHost(host: string | undefined): boolean {
    if (!host) return false;
    const port = String(this.port || this.options.port);
    return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host.toLowerCase());
  }

  private isAllowedOrigin(origin: string | undefined): boolean {
    if (!origin) return true; // Non-browser clients (Claude Code, CLIs) do not send Origin.
    try {
      const { hostname } = new URL(origin);
      return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
    } catch {
      return false;
    }
  }
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function rpcError(message: string): unknown {
  return { jsonrpc: '2.0', id: null, error: { code: -32000, message } };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) });
  res.end(data);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return undefined;
  }
}
