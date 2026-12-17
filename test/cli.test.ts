import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PoolConfigSchema } from '../src/config.js';
import { FAKE_SERVER, tempDir } from './helpers.js';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

describe('mcp-pool CLI', () => {
  const root = tempDir();
  const home = join(root, 'home');
  const claudeDir = join(root, 'claude');
  const env = { ...process.env, MCP_POOL_HOME: home, CLAUDE_CONFIG_DIR: claudeDir };
  const cli = async (...args: string[]) => {
    try {
      const { stdout } = await run(process.execPath, [CLI, ...args], { env, timeout: 30_000 });
      return { code: 0, stdout };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { code: e.code ?? 1, stdout: `${e.stdout ?? ''}${e.stderr ?? ''}` };
    }
  };

  beforeAll(async () => {
    const port = await freePort();
    await run(process.execPath, [CLI, 'config', 'path'], { env });
    writeFileSync(join(root, 'port'), String(port));
    const { mkdirSync } = await import('node:fs');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ daemon: { port }, servers: {} }));
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          remote: { type: 'http', url: 'https://example.invalid/mcp' },
          browser: { type: 'stdio', command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] },
        },
      }),
    );
  });

  afterAll(async () => {
    await cli('stop');
  });

  it('prints help and version', async () => {
    expect((await cli('--help')).stdout).toContain('Usage: mcp-pool');
    expect((await cli('--version')).stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('adds a server, runs the daemon and reports status', async () => {
    const added = await cli(
      'add',
      'fake',
      '--description',
      'test server',
      '--',
      process.execPath,
      FAKE_SERVER,
    );
    expect(added.code).toBe(0);
    expect((await cli('list')).stdout).toContain('fake  (shared)');
    expect((await cli('start')).stdout).toContain('Daemon started');
    const status = JSON.parse((await cli('status', '--json')).stdout);
    expect(status.servers.map((s: { name: string }) => s.name)).toEqual(['fake']);
    expect((await cli('status')).stdout).toMatch(/fake\s+shared\s+idle/);
    expect((await cli('url', 'fake')).stdout.trim()).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s\/fake\/mcp$/);
  });

  it('imports stdio servers from Claude Code and guesses modes', async () => {
    const res = await cli('import', '--all');
    expect(res.stdout).toContain('+ browser: per-session');
    expect(res.stdout).toContain('Daemon reloaded: added browser');
    const config = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'));
    expect(config.servers.browser.mode).toBe('per-session');
    expect(config.servers).not.toHaveProperty('remote');
    expect((await cli('switch', '--all', '--dry-run')).stdout).toContain(
      '~ browser: would point Claude Code',
    );
  });

  it('rejects bad input with a usage error', async () => {
    const res = await cli('add', 'bad name', '--', 'x');
    expect(res.code).toBe(2);
    expect(res.stdout).toContain('invalid server name');
    expect((await cli('frobnicate')).code).toBe(2);
  });

  it('removes a server and stops the daemon', async () => {
    expect((await cli('remove', 'browser')).stdout).toContain('Removed "browser"');
    expect((await cli('stop')).stdout).toContain('Daemon stopped');
    expect((await cli('status')).code).toBe(1);
  });
});

describe('JSON schema', () => {
  it('is up to date with the zod schema (run `npm run schema`)', () => {
    const file = fileURLToPath(new URL('../schema/config.schema.json', import.meta.url));
    const expected = z.toJSONSchema(PoolConfigSchema, { io: 'input', unrepresentable: 'any' });
    const actual = JSON.parse(readFileSync(file, 'utf8'));
    delete actual.title;
    expect(actual).toEqual(JSON.parse(JSON.stringify(expected)));
  });
});
