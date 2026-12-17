import { mkdirSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig, saveConfig } from '../src/config.js';
import { Daemon, ensureToken } from '../src/daemon.js';
import { resolvePaths } from '../src/paths.js';
import { FAKE_SERVER, startCount, tempDir } from './helpers.js';

const running: { daemon: Daemon; clients: Client[] }[] = [];

afterEach(async () => {
  for (const { daemon, clients } of running.splice(0)) {
    await Promise.all(clients.map((c) => c.close().catch(() => {})));
    await daemon.stop();
  }
});

function serverEntry(dir: string, extra: Record<string, unknown> = {}) {
  return {
    command: process.execPath,
    args: [FAKE_SERVER],
    env: { FAKE_START_LOG: join(dir, 'starts.log') },
    ...extra,
  };
}

async function startDaemon(servers: Record<string, unknown>) {
  const dir = tempDir();
  const paths = resolvePaths(join(dir, 'home'));
  const config = parseConfig({ servers });
  saveConfig(paths.config, config);
  const daemon = new Daemon({ paths, port: 0, config });
  const port = await daemon.start();
  const token = ensureToken(paths.token);
  const entry = { daemon, clients: [] as Client[] };
  running.push(entry);
  const connect = async (name: string) => {
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/s/${name}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: 'vitest', version: '1' });
    await client.connect(transport);
    entry.clients.push(client);
    return client;
  };
  return { dir, paths, port, token, daemon, connect };
}

function raw(
  port: number,
  path: string,
  headers: Record<string, string> = {},
  method = 'GET',
  body?: string,
) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('Daemon over HTTP', () => {
  it('shares one process between two MCP client sessions', async () => {
    const { connect, daemon } = await startDaemon({ fake: serverEntry(tempDir()) });
    const a = await connect('fake');
    const b = await connect('fake');
    const tools = await a.listTools();
    expect(tools.tools.map((t) => t.name)).toContain('echo');
    const pa = await a.callTool({ name: 'pid', arguments: {} });
    const pb = await b.callTool({ name: 'pid', arguments: {} });
    expect(pa.content).toEqual(pb.content);
    const status = daemon.status();
    expect(status.servers[0]!.instances).toHaveLength(1);
    expect(status.servers[0]!.sessions).toBe(2);
  });

  it('passes progress notifications through the HTTP stream', async () => {
    const { connect } = await startDaemon({ fake: serverEntry(tempDir()) });
    const a = await connect('fake');
    const seen: unknown[] = [];
    await a.callTool({ name: 'slow', arguments: { ms: 50 } }, undefined, { onprogress: (p) => seen.push(p) });
    expect(seen).toHaveLength(1);
  });

  it('answers initialize and tools/list for later sessions from cache', async () => {
    const logDir = tempDir();
    const { connect, daemon } = await startDaemon({ fake: serverEntry(logDir) });
    await (await connect('fake')).listTools();
    const b = await connect('fake');
    await b.listTools();
    expect(startCount(logDir)).toBe(1);
    expect(daemon.pools.get('fake')!.stats.cacheHits).toBeGreaterThanOrEqual(2);
  });

  it('rejects requests without the bearer token', async () => {
    const { port } = await startDaemon({ fake: serverEntry(tempDir()) });
    const res = await raw(port, '/s/fake/mcp', { 'content-type': 'application/json' }, 'POST', '{}');
    expect(res.status).toBe(403);
  });

  it('rejects foreign Host and Origin headers (DNS rebinding)', async () => {
    const { port, token } = await startDaemon({ fake: serverEntry(tempDir()) });
    const auth = { authorization: `Bearer ${token}` };
    expect((await raw(port, '/api/status', { ...auth, host: 'evil.example:80' })).status).toBe(403);
    expect((await raw(port, '/api/status', { ...auth, origin: 'https://evil.example' })).status).toBe(403);
    expect((await raw(port, '/api/status', auth)).status).toBe(200);
  });

  it('serves a health check without authentication', async () => {
    const { port } = await startDaemon({});
    const res = await raw(port, '/healthz');
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).service).toBe('mcp-pool');
  });

  it('returns 404 for unknown servers and unknown sessions', async () => {
    const { port, token } = await startDaemon({ fake: serverEntry(tempDir()) });
    const auth = {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    expect((await raw(port, '/s/nope/mcp', auth, 'POST', '{}')).status).toBe(404);
    const stale = await raw(
      port,
      '/s/fake/mcp',
      { ...auth, 'mcp-session-id': 'gone' },
      'POST',
      '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    );
    expect(stale.status).toBe(404);
  });

  it('applies config changes on reload', async () => {
    const { paths, daemon } = await startDaemon({ fake: serverEntry(tempDir()) });
    saveConfig(paths.config, parseConfig({ servers: { other: serverEntry(tempDir()) } }));
    const outcome = await daemon.reload();
    expect(outcome.added).toEqual(['other']);
    expect(outcome.removed).toEqual(['fake']);
    expect([...daemon.pools.keys()]).toEqual(['other']);
  });

  it('refuses to start when another live daemon holds the pid file', async () => {
    const paths = resolvePaths(join(tempDir(), 'home'));
    mkdirSync(paths.home, { recursive: true });
    writeFileSync(paths.pidFile, String(process.ppid)); // a process that is certainly alive
    const daemon = new Daemon({ paths, port: 0, config: parseConfig({}) });
    await expect(daemon.start()).rejects.toThrow(/already running/);
  });
});
