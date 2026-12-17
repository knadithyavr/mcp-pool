// Minimal MCP server over stdio used by the test suite.
// Env: FAKE_START_LOG (file to append "<pid>\n" on start), FAKE_FAIL_INIT=1 (exit before initialize).
import { appendFileSync } from 'node:fs';

if (process.env.FAKE_START_LOG) appendFileSync(process.env.FAKE_START_LOG, `${process.pid}\n`);
if (process.env.FAKE_FAIL_INIT) {
  process.stderr.write('fake-server: refusing to start (FAKE_FAIL_INIT)\n');
  process.exit(2);
}

let tools = ['echo', 'pid', 'slow', 'crash', 'elicit', 'notify', 'caps', 'hang', 'cancelled'];
let clientCapabilities = {};
let cancelled = 0;
const waitingForClient = new Map();
let buffer = '';

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const text = (value) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
});

function handle(message) {
  if (message.id !== undefined && message.method === undefined) {
    const resolve = waitingForClient.get(message.id);
    waitingForClient.delete(message.id);
    resolve?.(message);
    return;
  }
  const { id, method, params = {} } = message;
  switch (method) {
    case 'initialize':
      clientCapabilities = params.capabilities ?? {};
      return send({
        id,
        result: {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'fake-server', version: '1.0.0' },
          instructions: 'test server',
        },
      });
    case 'notifications/initialized':
      return;
    case 'notifications/cancelled':
      cancelled++;
      return;
    case 'ping':
      return send({ id, result: {} });
    case 'tools/list':
      return send({
        id,
        result: { tools: tools.map((name) => ({ name, inputSchema: { type: 'object' } })) },
      });
    case 'tools/call':
      return callTool(id, params);
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: `unknown method ${method}` } });
  }
}

function callTool(id, params) {
  const args = params.arguments ?? {};
  const token = params._meta?.progressToken;
  switch (params.name) {
    case 'echo':
      return send({ id, result: text(args) });
    case 'pid':
      return send({ id, result: text(String(process.pid)) });
    case 'slow':
      if (token !== undefined) {
        send({ method: 'notifications/progress', params: { progressToken: token, progress: 1, total: 2 } });
      }
      return setTimeout(
        () => send({ id, result: text({ done: args.tag ?? null, pid: process.pid }) }),
        args.ms ?? 200,
      );
    case 'crash':
      process.stderr.write('fake-server: crashing on request\n');
      return process.exit(3);
    case 'elicit': {
      const requestId = `srv-${id}`;
      waitingForClient.set(requestId, (response) =>
        send({ id, result: text({ answer: response.result ?? null }) }),
      );
      return send({
        id: requestId,
        method: 'elicitation/create',
        params: { message: 'Continue?', requestedSchema: { type: 'object' } },
      });
    }
    case 'notify':
      tools = [...tools, `added${tools.length}`];
      send({ method: 'notifications/tools/list_changed' });
      return send({ id, result: text('ok') });
    case 'caps':
      return send({ id, result: text(clientCapabilities) });
    case 'hang':
      return;
    case 'cancelled':
      return send({ id, result: text(String(cancelled)) });
    default:
      return send({ id, error: { code: -32602, message: `unknown tool ${params.name}` } });
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim()) handle(JSON.parse(line));
  }
});
process.stdin.on('end', () => process.exit(0));
