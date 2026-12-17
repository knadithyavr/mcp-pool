import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Methods whose results are cached and served without starting the server. */
export const CACHEABLE_METHODS = new Set([
  'tools/list',
  'prompts/list',
  'resources/list',
  'resources/templates/list',
]);

const LIST_CHANGED: Record<string, string> = {
  'notifications/tools/list_changed': 'tools/list',
  'notifications/prompts/list_changed': 'prompts/list',
  'notifications/resources/list_changed': 'resources/',
};

interface CacheFile {
  version: 1;
  specHash: string;
  initialize?: Record<string, unknown>;
  lists: Record<string, Record<string, unknown>>;
}

export function listKey(method: string, params: Record<string, unknown> | undefined): string {
  if (!params) return method;
  const rest = Object.fromEntries(Object.entries(params).filter(([k]) => k !== '_meta'));
  return Object.keys(rest).length === 0 ? method : `${method} ${JSON.stringify(rest)}`;
}

/**
 * Persistent per-server cache of the `initialize` result and list results. It is discarded
 * when the server definition (command, args, env, cwd) changes, and per-kind when the server
 * announces a list change.
 */
export class ServerCache {
  private data: CacheFile;
  private readonly file: string | undefined;

  constructor(cacheDir: string | undefined, serverName: string, specHash: string) {
    this.file = cacheDir ? join(cacheDir, `${serverName}.json`) : undefined;
    this.data = { version: 1, specHash, lists: {} };
    if (!this.file) return;
    try {
      const loaded = JSON.parse(readFileSync(this.file, 'utf8')) as CacheFile;
      if (loaded.version === 1 && loaded.specHash === specHash)
        this.data = { ...loaded, lists: loaded.lists ?? {} };
    } catch {
      // Missing or unreadable cache: start empty.
    }
  }

  get initialize(): Record<string, unknown> | undefined {
    return this.data.initialize;
  }

  setInitialize(value: Record<string, unknown>): void {
    this.data.initialize = value;
    this.persist();
  }

  getList(key: string): Record<string, unknown> | undefined {
    return this.data.lists[key];
  }

  /** Stores a list result; returns true if it differs from what was cached. */
  setList(key: string, value: Record<string, unknown>): boolean {
    const before = this.data.lists[key];
    if (before !== undefined && JSON.stringify(before) === JSON.stringify(value)) return false;
    this.data.lists[key] = value;
    this.persist();
    return before !== undefined;
  }

  listKeys(): string[] {
    return Object.keys(this.data.lists);
  }

  /** Drops cached lists affected by a `notifications/.../list_changed`. Returns true if it matched one. */
  invalidateFor(notification: string): boolean {
    const prefix = LIST_CHANGED[notification];
    if (!prefix) return false;
    for (const key of Object.keys(this.data.lists)) if (key.startsWith(prefix)) delete this.data.lists[key];
    this.persist();
    return true;
  }

  get hasEntries(): boolean {
    return this.data.initialize !== undefined;
  }

  private persist(): void {
    if (!this.file) return;
    try {
      mkdirSync(join(this.file, '..'), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {
      // The cache is an optimisation; failing to write it must never break a request.
    }
  }
}
