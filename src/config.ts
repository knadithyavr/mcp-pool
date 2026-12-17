import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const DEFAULT_PORT = 47821;

export const ServerConfigSchema = z
  .object({
    description: z.string().optional().describe('Free text shown in `mcp-pool status`.'),
    command: z
      .string()
      .min(1)
      .describe('Executable to run. Supports ${VAR}, ${VAR:-default} and a leading ~/.'),
    args: z.array(z.string()).default([]).describe('Arguments. Supports ${VAR} expansion.'),
    env: z
      .record(z.string(), z.string())
      .default({})
      .describe(
        'Extra environment variables, merged over the daemon environment. Supports ${VAR} expansion.',
      ),
    cwd: z
      .string()
      .optional()
      .describe('Working directory for the server process. Defaults to the user home.'),
    mode: z
      .enum(['shared', 'per-session'])
      .default('shared')
      .describe(
        'shared: one process serves every session (stateless servers). per-session: each session gets its own process (browsers, REPLs, anything holding state).',
      ),
    idleTimeoutSec: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Stop a process after this many seconds without traffic. 0 = never. Default 600 (shared), 1800 (per-session).',
      ),
    minInstances: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe('shared mode: processes kept running even when idle (started with the daemon).'),
    maxInstances: z
      .number()
      .int()
      .min(1)
      .default(1)
      .describe('shared mode: upper bound on processes. Only raise this for servers that keep no state.'),
    scaleUpAt: z
      .number()
      .int()
      .min(1)
      .default(4)
      .describe(
        'shared mode: start another process when every running one has at least this many requests in flight.',
      ),
    startupTimeoutSec: z
      .number()
      .int()
      .min(1)
      .default(60)
      .describe('How long a process may take to answer `initialize`.'),
    enabled: z.boolean().default(true),
  })
  .strict()
  .refine((s) => s.minInstances <= s.maxInstances, { message: 'minInstances must be <= maxInstances' });

export const DaemonConfigSchema = z
  .object({
    host: z
      .enum(['127.0.0.1', '::1', 'localhost'])
      .default('127.0.0.1')
      .describe('Loopback address to listen on.'),
    port: z.number().int().min(1).max(65535).default(DEFAULT_PORT),
    logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    sessionTtlHours: z
      .number()
      .min(1)
      .default(168)
      .describe(
        'Forget an HTTP session after this long without requests. Clients re-initialize transparently.',
      ),
  })
  .strict();

export const PoolConfigSchema = z
  .object({
    $schema: z.string().optional(),
    daemon: DaemonConfigSchema.prefault({}),
    servers: z.record(z.string(), ServerConfigSchema).default({}),
  })
  .strict()
  .superRefine((config, ctx) => {
    for (const name of Object.keys(config.servers)) {
      if (!SERVER_NAME_PATTERN.test(name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['servers', name],
          message: `Server names may use letters, digits, ".", "_" and "-" (max 64 characters): "${name}"`,
        });
      }
    }
  });

export type ServerConfig = z.output<typeof ServerConfigSchema>;
export type ServerConfigInput = z.input<typeof ServerConfigSchema>;
export type DaemonConfig = z.output<typeof DaemonConfigSchema>;
export type PoolConfig = z.output<typeof PoolConfigSchema>;

export class ConfigError extends Error {}

export function parseConfig(raw: unknown, source = 'config'): PoolConfig {
  const result = PoolConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(`Invalid ${source}:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

export function loadConfig(file: string): PoolConfig {
  if (!existsSync(file)) return parseConfig({});
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Cannot parse ${file}: ${(err as Error).message}`);
  }
  return parseConfig(raw, file);
}

/** Path of the JSON Schema shipped with the package, for editor completion in config.json. */
export function bundledSchemaPath(): string {
  return fileURLToPath(new URL('../schema/config.schema.json', import.meta.url));
}

/** Writes the config atomically with 0600 permissions (it can hold credentials). */
export function saveConfig(file: string, config: PoolConfig | Record<string, unknown>): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const withSchema = { $schema: bundledSchemaPath(), ...config };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(withSchema, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
}

export function effectiveIdleTimeoutMs(server: ServerConfig): number {
  const sec = server.idleTimeoutSec ?? (server.mode === 'per-session' ? 1800 : 600);
  return sec * 1000;
}

const VAR_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/** Expands ${VAR} and ${VAR:-default}. Throws if a variable without default is unset. */
export function expandVars(value: string, env: NodeJS.ProcessEnv, context: string): string {
  return value.replace(VAR_PATTERN, (_match, name: string, fallback: string | undefined) => {
    const found = env[name];
    if (found !== undefined && found !== '') return found;
    if (fallback !== undefined) return fallback;
    throw new ConfigError(`${context}: environment variable ${name} is not set`);
  });
}

function expandHome(value: string): string {
  return value === '~' || value.startsWith('~/') ? homedir() + value.slice(1) : value;
}

export interface SpawnSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

/** Resolves a server entry into the exact process to start, using the daemon environment. */
export function resolveSpawnSpec(name: string, server: ServerConfig, env: NodeJS.ProcessEnv): SpawnSpec {
  const ctx = `server "${name}"`;
  const extraEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(server.env)) extraEnv[k] = expandVars(v, env, `${ctx} env ${k}`);
  const cwd = server.cwd ? expandHome(expandVars(server.cwd, env, `${ctx} cwd`)) : homedir();
  return {
    command: expandHome(expandVars(server.command, env, `${ctx} command`)),
    args: server.args.map((a) => expandVars(a, env, `${ctx} args`)),
    env: extraEnv,
    cwd: isAbsolute(cwd) ? cwd : resolve(homedir(), cwd),
  };
}

/** Identity of a server's process definition; the tool-list cache is keyed on it. */
export function specHash(spec: SpawnSpec): string {
  const canonical = JSON.stringify({
    command: spec.command,
    args: spec.args,
    env: Object.fromEntries(Object.entries(spec.env).sort(([a], [b]) => a.localeCompare(b))),
    cwd: spec.cwd,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}
