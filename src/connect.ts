import type { Readable, Writable } from 'node:stream';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { serverPath } from './http.js';
import { asMessage, errorResponse, ErrorCode, isRequest, isResponse, type RequestId } from './jsonrpc.js';
import type { Endpoint } from './control.js';

export interface BridgeOptions {
  name: string;
  endpoint: Endpoint;
  stdin?: Readable;
  stdout?: Writable;
  onLog?: (message: string) => void;
}

export interface Bridge {
  closed: Promise<void>;
  close(): Promise<void>;
}

/**
 * Bridges an MCP client that only speaks stdio to a pooled server on the daemon.
 *
 * If the daemon restarts, the HTTP session is gone (404). The bridge then opens a new
 * session by replaying the client's original `initialize` and resends the message, so the
 * client never notices.
 */
export async function startBridge(options: BridgeOptions): Promise<Bridge> {
  const log = options.onLog ?? (() => {});
  const url = new URL(options.endpoint.baseUrl + serverPath(options.name));
  const stdio = new StdioServerTransport(options.stdin, options.stdout);
  let initialize: JSONRPCMessage | undefined;
  let http: StreamableHTTPClientTransport | undefined;
  let reconnecting: Promise<void> | undefined;
  let swallow: { id: RequestId; resolve: () => void } | undefined;
  let finished = false;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));

  const open = async () => {
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${options.endpoint.token}` } },
    });
    transport.onmessage = (message) => {
      if (swallow && isResponse(message) && message.id === swallow.id) {
        const { resolve } = swallow;
        swallow = undefined;
        resolve();
        return;
      }
      if (isResponse(message) && initialize && message.id === (initialize as { id?: RequestId }).id) {
        const version = (message.result as { protocolVersion?: string } | undefined)?.protocolVersion;
        if (version) transport.setProtocolVersion(version);
      }
      void stdio.send(message);
    };
    transport.onerror = (err) => log(`http transport error: ${err.message}`);
    await transport.start();
    http = transport;
  };

  const reconnect = async () => {
    log('daemon session lost; opening a new one');
    await http?.close().catch(() => {});
    await open();
    if (!initialize) return;
    const id = `mcp-pool-reinit-${Date.now()}`;
    const answered = new Promise<void>((resolve) => (swallow = { id, resolve }));
    await http!.send({ ...(initialize as object), id } as JSONRPCMessage);
    await answered;
    await http!.send({ jsonrpc: '2.0', method: 'notifications/initialized' } as JSONRPCMessage);
  };

  const deliver = async (message: JSONRPCMessage) => {
    if (reconnecting) await reconnecting;
    try {
      await http!.send(message);
    } catch (err) {
      const sessionGone = err instanceof StreamableHTTPError && err.code === 404 && initialize !== undefined;
      if (sessionGone && (message as { method?: string }).method !== 'initialize') {
        reconnecting ??= reconnect().finally(() => (reconnecting = undefined));
        await reconnecting;
        await http!.send(message);
        return;
      }
      throw err;
    }
  };

  stdio.onmessage = (message) => {
    if ((message as { method?: string }).method === 'initialize') initialize = message;
    deliver(message).catch((err: Error) => {
      log(`forwarding failed: ${err.message}`);
      if (isRequest(message)) {
        void stdio.send(
          asMessage(
            errorResponse(
              message.id,
              ErrorCode.ServerUnavailable,
              `mcp-pool: cannot reach the daemon: ${err.message}`,
            ),
          ),
        );
      }
    });
  };

  const close = async () => {
    if (finished) return;
    finished = true;
    await http?.close().catch(() => {});
    await stdio.close().catch(() => {});
    resolveClosed();
  };
  stdio.onclose = () => void close();
  // The SDK stdio transport does not report end-of-input; the client exiting closes stdin.
  (options.stdin ?? process.stdin).once('end', () => void close());

  await open();
  await stdio.start();
  return { closed, close };
}
