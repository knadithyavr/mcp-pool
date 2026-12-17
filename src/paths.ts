import { homedir } from 'node:os';
import { join } from 'node:path';

/** Filesystem layout of an mcp-pool home directory (default `~/.mcp-pool`, override with MCP_POOL_HOME). */
export interface PoolPaths {
  home: string;
  config: string;
  token: string;
  pidFile: string;
  cacheDir: string;
  logsDir: string;
  serverLogsDir: string;
  daemonLog: string;
  claudeBackup: string;
}

export function resolvePaths(home = process.env.MCP_POOL_HOME || join(homedir(), '.mcp-pool')): PoolPaths {
  const logsDir = join(home, 'logs');
  return {
    home,
    config: join(home, 'config.json'),
    token: join(home, 'token'),
    pidFile: join(home, 'daemon.pid'),
    cacheDir: join(home, 'cache'),
    logsDir,
    serverLogsDir: join(logsDir, 'servers'),
    daemonLog: join(logsDir, 'daemon.log'),
    claudeBackup: join(home, 'claude-backup.json'),
  };
}
