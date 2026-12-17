import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ClaudeBackup,
  guessMode,
  isPooledEntry,
  isStdio,
  localShadows,
  pooledEntry,
  toPoolEntry,
} from '../src/claude.js';
import { tempDir } from './helpers.js';

const ep = { baseUrl: 'http://127.0.0.1:47821', token: 't0k3n' };

describe('Claude Code integration helpers', () => {
  it('guesses per-session for browsers and REPLs, shared otherwise', () => {
    expect(guessMode('chrome-devtools', { command: 'npx', args: ['-y', 'chrome-devtools-mcp@1'] })).toBe(
      'per-session',
    );
    expect(guessMode('pw', { command: 'npx', args: ['@playwright/mcp@latest'] })).toBe('per-session');
    expect(guessMode('mysql-dev', { command: 'node', args: ['server.js'] })).toBe('shared');
  });

  it('converts a stdio entry, keeping env only when present', () => {
    expect(toPoolEntry('db', { command: 'node', args: ['s.js'], env: { A: '1' } })).toEqual({
      command: 'node',
      args: ['s.js'],
      env: { A: '1' },
      mode: 'shared',
    });
    expect(toPoolEntry('db', { type: 'stdio', command: 'node', env: {} })).not.toHaveProperty('env');
  });

  it('recognises stdio and pooled entries', () => {
    expect(isStdio({ command: 'x' })).toBe(true);
    expect(isStdio({ type: 'http', url: 'https://x' })).toBe(false);
    const pooled = pooledEntry('db', ep);
    expect(pooled).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:47821/s/db/mcp',
      headers: { Authorization: 'Bearer t0k3n' },
    });
    expect(isPooledEntry(pooled, ep, 'db')).toBe(true);
    expect(isPooledEntry(pooled, ep, 'other')).toBe(false);
  });

  it('finds project-local entries that shadow the user-scope one', () => {
    const config = {
      projects: {
        '/a': { mcpServers: { db: { command: 'node' } } },
        '/b': { mcpServers: { other: { command: 'node' } } },
        '/c': { mcpServers: { db: { type: 'http' as const, url: 'https://x' } } },
      },
    };
    expect(localShadows(config, 'db')).toEqual(['/a']);
  });

  it('keeps the first backup so a second switch cannot overwrite the original', () => {
    const file = join(tempDir(), 'backup.json');
    const backup = new ClaudeBackup(file);
    backup.remember('db', { command: 'node' });
    backup.remember('db', pooledEntry('db', ep));
    expect(new ClaudeBackup(file).get('db')).toEqual({ command: 'node' });
    backup.forget('db');
    expect(new ClaudeBackup(file).names()).toEqual([]);
  });
});
