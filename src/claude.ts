import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ServerConfigInput } from './config.js';
import type { Endpoint } from './control.js';
import { serverPath } from './http.js';

/** An MCP server entry as stored by Claude Code. */
export interface ClaudeServerEntry {
  type?: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  [key: string]: unknown;
}

interface ClaudeConfigFile {
  mcpServers?: Record<string, ClaudeServerEntry>;
  projects?: Record<string, { mcpServers?: Record<string, ClaudeServerEntry> }>;
}

/** Location of Claude Code's main config file (`~/.claude.json`, or inside CLAUDE_CONFIG_DIR). */
export function claudeConfigPath(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  return dir ? join(dir, '.claude.json') : join(homedir(), '.claude.json');
}

export function readClaudeConfig(file = claudeConfigPath()): ClaudeConfigFile {
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, 'utf8')) as ClaudeConfigFile;
}

export function isStdio(entry: ClaudeServerEntry): boolean {
  return (entry.type === undefined || entry.type === 'stdio') && typeof entry.command === 'string';
}

export function isPooledEntry(entry: ClaudeServerEntry | undefined, ep: Endpoint, name: string): boolean {
  return entry?.type === 'http' && entry.url === ep.baseUrl + serverPath(name);
}

/** User-scope servers (visible in every project). */
export function userServers(config: ClaudeConfigFile): Record<string, ClaudeServerEntry> {
  return config.mcpServers ?? {};
}

/** Projects whose local-scope entry with this name overrides the user-scope one. */
export function localShadows(config: ClaudeConfigFile, name: string): string[] {
  return Object.entries(config.projects ?? {})
    .filter(([, project]) => project.mcpServers?.[name] && isStdio(project.mcpServers[name]!))
    .map(([path]) => path);
}

const STATEFUL_HINT =
  /chrome|devtools|playwright|puppeteer|browser|selenium|webdriver|repl|jupyter|terminal|shell/i;

/** Best guess at a safe sharing mode; browsers and REPLs hold per-session state. */
export function guessMode(name: string, entry: ClaudeServerEntry): 'shared' | 'per-session' {
  const haystack = [name, entry.command ?? '', ...(entry.args ?? [])].join(' ');
  return STATEFUL_HINT.test(haystack) ? 'per-session' : 'shared';
}

export function toPoolEntry(name: string, entry: ClaudeServerEntry): ServerConfigInput {
  const out: ServerConfigInput = {
    command: entry.command!,
    args: entry.args ?? [],
    mode: guessMode(name, entry),
  };
  if (entry.env && Object.keys(entry.env).length > 0) out.env = entry.env;
  return out;
}

export function pooledEntry(name: string, ep: Endpoint): ClaudeServerEntry {
  return {
    type: 'http',
    url: ep.baseUrl + serverPath(name),
    headers: { Authorization: `Bearer ${ep.token}` },
  };
}

export class ClaudeCliError extends Error {}

/** Runs `claude mcp ...`. Going through the CLI keeps Claude Code in charge of its own config file. */
export function claudeMcp(args: string[], cwd?: string): string {
  const res = spawnSync('claude', ['mcp', ...args], {
    encoding: 'utf8',
    cwd,
    shell: process.platform === 'win32',
  });
  if (res.error)
    throw new ClaudeCliError(`cannot run \`claude\`: ${res.error.message} (is Claude Code on PATH?)`);
  if (res.status !== 0)
    throw new ClaudeCliError((res.stderr || res.stdout || `claude mcp ${args[0]} failed`).trim());
  return res.stdout;
}

/** Original Claude Code entries, so `mcp-pool revert` can put them back. */
export class ClaudeBackup {
  private data: Record<string, ClaudeServerEntry>;

  constructor(private readonly file: string) {
    this.data = existsSync(file)
      ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, ClaudeServerEntry>)
      : {};
  }

  get(name: string): ClaudeServerEntry | undefined {
    return this.data[name];
  }

  names(): string[] {
    return Object.keys(this.data);
  }

  /** Keeps the first backup: switching twice must not overwrite the original with the pooled entry. */
  remember(name: string, entry: ClaudeServerEntry): void {
    this.data[name] ??= entry;
    this.save();
  }

  forget(name: string): void {
    delete this.data[name];
    this.save();
  }

  private save(): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

/** Points Claude Code's user-scope entry at the pool, remembering the original. */
export function switchToPool(
  name: string,
  original: ClaudeServerEntry,
  ep: Endpoint,
  backup: ClaudeBackup,
): void {
  backup.remember(name, original);
  claudeMcp(['remove', name, '--scope', 'user']);
  claudeMcp(['add-json', name, JSON.stringify(pooledEntry(name, ep)), '--scope', 'user']);
}

export function revertFromPool(name: string, backup: ClaudeBackup): void {
  const original = backup.get(name);
  if (!original) throw new ClaudeCliError(`no saved Claude Code entry for "${name}"`);
  try {
    claudeMcp(['remove', name, '--scope', 'user']);
  } catch {
    // Already removed; adding the original back is what matters.
  }
  claudeMcp(['add-json', name, JSON.stringify(original), '--scope', 'user']);
  backup.forget(name);
}
