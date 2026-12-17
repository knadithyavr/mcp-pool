import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { startBridge, type Bridge } from '../src/connect.js';
import { Daemon, ensureToken } from '../src/daemon.js';
import { resolvePaths } from '../src/paths.js';
import { FAKE_SERVER, tempDir, waitFor } from './helpers.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** Line-oriented JSON-RPC client over in-memory pipes, standing in for an MCP client process. */
function stdioClient() {
  const toBridge = new PassThrough();
  const fromBridge = new PassThrough();
  const received: Record<string, unknown>[] = [];
  let buffer = '';
  fromBridge.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    let i: number;
    while ((i = buffer.indexOf('\n')) !== -1) {
      received.push(JSON.parse(buffer.slice(0, i)));
      buffer = buffer.slice(i + 1);
    }
  });
  const send = (m: object) => toBridge.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  const response = async (id: number) => {
    await waitFor(() => received.some((m) => m.id === id), 8000, `response ${id}`);
    return received.find((m) => m.id === id)!;
  };
  return { toBridge, fromBridge, send, response };
}

async function daemonAt(home: string, port = 0) {
  const paths = resolvePaths(home);
  const config = parseConfig({ servers: { fake: { command: process.execPath, args: [FAKE_SERVER] } } });
  const daemon = new Daemon({ paths, port, config });
  const actual = await daemon.start();
  return { daemon, port: actual, token: ensureToken(paths.token) };
}

describe('stdio bridge', () => {
  it('relays a full session and survives a daemon restart', async () => {
    const home = join(tempDir(), 'home');
    const first = await daemonAt(home);
    const { port, token } = first;
    let daemon = first.daemon;
    const client = stdioClient();
    const bridge: Bridge = await startBridge({
      name: 'fake',
      endpoint: { baseUrl: `http://127.0.0.1:${port}`, token },
      stdin: client.toBridge,
      stdout: client.fromBridge,
    });
    cleanup.push(async () => {
      await bridge.close();
      await daemon.stop();
    });

    client.send({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    expect((await client.response(1)).result).toHaveProperty('serverInfo');
    client.send({ method: 'notifications/initialized' });
    client.send({ id: 2, method: 'tools/call', params: { name: 'echo', arguments: { n: 1 } } });
    expect(JSON.stringify((await client.response(2)).result)).toContain('{\\"n\\":1}');

    // Restart the daemon on the same port: the old HTTP session no longer exists.
    await daemon.stop();
    ({ daemon } = await daemonAt(home, port));
    client.send({ id: 3, method: 'tools/call', params: { name: 'echo', arguments: { n: 2 } } });
    expect(JSON.stringify((await client.response(3)).result)).toContain('{\\"n\\":2}');
  });
});
