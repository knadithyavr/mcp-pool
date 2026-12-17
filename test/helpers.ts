import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ServerConfigSchema, resolveSpawnSpec, type ServerConfigInput } from '../src/config.js';
import { silentLogger } from '../src/logger.js';
import { ServerPool, type ClientSession } from '../src/pool.js';

export const FAKE_SERVER = fileURLToPath(new URL('./fixtures/fake-server.mjs', import.meta.url));

export function tempDir(prefix = 'mcp-pool-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function fakeServerConfig(
  overrides: Partial<ServerConfigInput> = {},
  env: Record<string, string> = {},
) {
  return ServerConfigSchema.parse({ command: process.execPath, args: [FAKE_SERVER], env, ...overrides });
}

export function makePool(options: {
  dir: string;
  config?: Partial<ServerConfigInput>;
  env?: Record<string, string>;
  name?: string;
  reapIntervalMs?: number;
}): ServerPool {
  const name = options.name ?? 'fake';
  const config = fakeServerConfig(options.config, {
    FAKE_START_LOG: join(options.dir, 'starts.log'),
    ...options.env,
  });
  return new ServerPool({
    name,
    config,
    spec: resolveSpawnSpec(name, config, process.env),
    log: silentLogger,
    cacheDir: join(options.dir, 'cache'),
    reapIntervalMs: options.reapIntervalMs ?? 50,
  });
}

export function startCount(dir: string): number {
  try {
    return readFileSync(join(dir, 'starts.log'), 'utf8').trim().split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

type Message = Record<string, unknown> & {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
};

/** In-memory ClientSession that records what the pool sends it. */
export class TestClient implements ClientSession {
  readonly messages: { message: Message; related: string | number | undefined }[] = [];
  private nextId = 1;
  private readonly waiters = new Map<string | number, (m: Message) => void>();
  /** Automatic answers to server→client requests, by method. */
  readonly answers = new Map<string, Record<string, unknown>>();

  constructor(
    readonly id: string,
    private readonly pool: ServerPool,
  ) {
    pool.attach(this);
  }

  send(message: object, related?: string | number): void {
    const m = message as Message;
    this.messages.push({ message: m, related });
    if (m.method === undefined && m.id !== undefined) {
      this.waiters.get(m.id)?.(m);
      this.waiters.delete(m.id);
      return;
    }
    if (m.method && m.id !== undefined && this.answers.has(m.method)) {
      void this.pool.handleClientMessage(this, {
        jsonrpc: '2.0',
        id: m.id,
        result: this.answers.get(m.method)!,
      });
    }
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    id: string | number = this.nextId++,
  ): Promise<Message> {
    const response = new Promise<Message>((resolve) => this.waiters.set(id, resolve));
    void this.pool.handleClientMessage(this, { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
    return response;
  }

  notify(method: string, params?: Record<string, unknown>): Promise<void> {
    return this.pool.handleClientMessage(this, { jsonrpc: '2.0', method, ...(params ? { params } : {}) });
  }

  initialize(): Promise<Message> {
    return this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: { roots: { listChanged: true }, elicitation: {} },
      clientInfo: { name: 'test-client', version: '1' },
    });
  }

  callTool(
    name: string,
    args: Record<string, unknown> = {},
    meta?: Record<string, unknown>,
  ): Promise<Message> {
    return this.request('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
  }

  notifications(method: string): Message[] {
    return this.messages.map((m) => m.message).filter((m) => m.method === method && m.id === undefined);
  }
}

export function toolText(response: Record<string, unknown>): string {
  const result = response.result as { content?: { text?: string }[] } | undefined;
  return result?.content?.[0]?.text ?? '';
}

export async function waitFor(check: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
