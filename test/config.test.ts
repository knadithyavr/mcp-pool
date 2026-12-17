import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  effectiveIdleTimeoutMs,
  expandVars,
  loadConfig,
  parseConfig,
  resolveSpawnSpec,
  saveConfig,
  specHash,
} from '../src/config.js';
import { tempDir } from './helpers.js';

describe('config', () => {
  it('applies defaults', () => {
    const config = parseConfig({ servers: { a: { command: 'node' } } });
    expect(config.daemon).toEqual({ host: '127.0.0.1', port: 47821, logLevel: 'info', sessionTtlHours: 168 });
    expect(config.servers.a).toMatchObject({
      args: [],
      env: {},
      mode: 'shared',
      maxInstances: 1,
      enabled: true,
    });
  });

  it('rejects unknown keys, bad names and bad bounds with readable messages', () => {
    expect(() => parseConfig({ servers: { a: { command: 'x', comand: 'typo' } } })).toThrow(ConfigError);
    expect(() => parseConfig({ servers: { 'bad name': { command: 'x' } } })).toThrow(/Server names/);
    expect(() => parseConfig({ servers: { a: { command: 'x', minInstances: 3, maxInstances: 1 } } })).toThrow(
      /minInstances/,
    );
    expect(() => parseConfig({ daemon: { host: '0.0.0.0' } })).toThrow(ConfigError);
  });

  it('uses mode-specific idle defaults', () => {
    const { servers } = parseConfig({
      servers: {
        s: { command: 'x' },
        p: { command: 'x', mode: 'per-session' },
        n: { command: 'x', idleTimeoutSec: 0 },
      },
    });
    expect(effectiveIdleTimeoutMs(servers.s!)).toBe(600_000);
    expect(effectiveIdleTimeoutMs(servers.p!)).toBe(1_800_000);
    expect(effectiveIdleTimeoutMs(servers.n!)).toBe(0);
  });

  it('expands variables with defaults and reports missing ones', () => {
    expect(expandVars('${A}-${B:-two}', { A: 'one' }, 'ctx')).toBe('one-two');
    expect(() => expandVars('${MISSING}', {}, 'server "x" env TOKEN')).toThrow(/MISSING is not set/);
  });

  it('resolves the spawn spec, expanding ~ and variables', () => {
    const { servers } = parseConfig({
      servers: {
        a: { command: '~/bin/tool', args: ['--key', '${KEY}'], env: { T: '${KEY}' }, cwd: '~/work' },
      },
    });
    const spec = resolveSpawnSpec('a', servers.a!, { KEY: 'k1' });
    expect(spec).toEqual({
      command: join(homedir(), 'bin/tool'),
      args: ['--key', 'k1'],
      env: { T: 'k1' },
      cwd: join(homedir(), 'work'),
    });
    expect(specHash(spec)).toBe(specHash({ ...spec, env: { T: 'k1' } }));
    expect(specHash(spec)).not.toBe(specHash({ ...spec, args: ['--key', 'k2'] }));
  });

  it('round-trips through disk with 0600 permissions', async () => {
    const file = join(tempDir(), 'config.json');
    saveConfig(file, parseConfig({ servers: { a: { command: 'node' } } }));
    expect(loadConfig(file).servers.a!.command).toBe('node');
    if (process.platform !== 'win32') {
      const { statSync } = await import('node:fs');
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it('treats a missing file as an empty configuration', () => {
    expect(loadConfig(join(tempDir(), 'nope.json')).servers).toEqual({});
  });
});
