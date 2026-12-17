import type { DaemonStatus } from './daemon.js';
import type { PoolStatus } from './pool.js';

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`;
  return `${Math.floor(h / 24)}d`;
}

export function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, col) => Math.max(...rows.map((r) => (r[col] ?? '').length)));
  return rows
    .map((r) =>
      r
        .map((cell, i) => cell.padEnd(widths[i]!))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}

export function serverState(s: PoolStatus): string {
  const ready = s.instances.filter((i) => i.state === 'ready').length;
  if (ready > 0) return 'running';
  if (s.instances.some((i) => i.state === 'starting')) return 'starting';
  if (s.consecutiveFailures > 0) return 'failing';
  return s.cached ? 'idle' : 'idle (no cache)';
}

export function formatStatus(status: DaemonStatus, now = Date.now()): string {
  const header =
    `mcp-pool ${status.version} · pid ${status.pid} · ${status.url} · up ${duration(now - status.startedAt)}` +
    ` · ${status.activeSessions} active session${status.activeSessions === 1 ? '' : 's'}`;
  if (status.servers.length === 0 && Object.keys(status.configErrors).length === 0) {
    return `${header}\n\nNo servers configured. Add one with \`mcp-pool add\` or \`mcp-pool import\`.`;
  }
  const rows = [['SERVER', 'MODE', 'STATE', 'PROCS', 'ACTIVE SESSIONS', 'CALLS', 'CACHE HITS', 'LAST USED']];
  for (const s of status.servers) {
    const last = Math.max(0, ...s.instances.map((i) => i.lastActivity));
    rows.push([
      s.name,
      s.mode,
      serverState(s),
      String(s.instances.length),
      String(s.activeSessions),
      String(s.stats.requests),
      String(s.stats.cacheHits),
      last ? `${duration(now - last)} ago` : '-',
    ]);
  }
  const lines = [header, '', table(rows)];
  for (const s of status.servers) {
    if (s.lastError) lines.push('', `${s.name}: ${s.lastError.split('\n').join('\n  ')}`);
  }
  for (const [name, error] of Object.entries(status.configErrors))
    lines.push('', `${name}: not started: ${error}`);
  return lines.join('\n');
}
