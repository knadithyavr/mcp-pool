import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { cliPath } from './control.js';
import type { PoolPaths } from './paths.js';

const LAUNCHD_LABEL = 'com.mcp-pool.daemon';
const SYSTEMD_UNIT = 'mcp-pool.service';

export interface ServiceInfo {
  kind: 'launchd' | 'systemd';
  file: string;
  installed: boolean;
}

export class ServiceUnsupported extends Error {
  constructor() {
    super(
      `running mcp-pool as a service is not supported on ${process.platform} yet; ` +
        'start it at logon with `mcp-pool start` (for example from Task Scheduler)',
    );
  }
}

export function serviceInfo(): ServiceInfo {
  if (process.platform === 'darwin') {
    const file = join(homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
    return { kind: 'launchd', file, installed: existsSync(file) };
  }
  if (process.platform === 'linux') {
    const file = join(homedir(), '.config', 'systemd', 'user', SYSTEMD_UNIT);
    return { kind: 'systemd', file, installed: existsSync(file) };
  }
  throw new ServiceUnsupported();
}

function run(cmd: string, args: string[], allowFailure = false): string {
  const res = spawnSync(cmd, args, { encoding: 'utf8' });
  if (!allowFailure && (res.error || res.status !== 0)) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${(res.stderr || res.error?.message || '').trim()}`);
  }
  return res.stdout ?? '';
}

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Environment the service runs with: PATH matters, so servers started via npx/uv/docker are found. */
function serviceEnv(paths: PoolPaths): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
  if (process.env.MCP_POOL_HOME) env.MCP_POOL_HOME = paths.home;
  for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS']) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  return env;
}

export function launchdPlist(paths: PoolPaths): string {
  const env = Object.entries(serviceEnv(paths))
    .map(([k, v]) => `      <key>${xml(k)}</key>\n      <string>${xml(v)}</string>`)
    .join('\n');
  const log = xml(join(paths.logsDir, 'service.log'));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${LAUNCHD_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${xml(process.execPath)}</string>
      <string>${xml(cliPath())}</string>
      <string>daemon</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
${env}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>StandardOutPath</key>
    <string>${log}</string>
    <key>StandardErrorPath</key>
    <string>${log}</string>
  </dict>
</plist>
`;
}

export function systemdUnit(paths: PoolPaths): string {
  const env = Object.entries(serviceEnv(paths))
    .map(([k, v]) => `Environment="${k}=${v.replace(/"/g, '\\"')}"`)
    .join('\n');
  return `[Unit]
Description=mcp-pool: shared MCP servers for AI coding sessions
After=network.target

[Service]
ExecStart="${process.execPath}" "${cliPath()}" daemon
Restart=on-failure
RestartSec=5
${env}

[Install]
WantedBy=default.target
`;
}

export function installService(paths: PoolPaths): ServiceInfo {
  const info = serviceInfo();
  mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
  closeSync(openSync(join(paths.logsDir, 'service.log'), 'a', 0o600)); // launchd would create it 0644
  if (info.kind === 'launchd') {
    mkdirSync(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(info.file, launchdPlist(paths), { mode: 0o644 });
    const domain = `gui/${userInfo().uid}`;
    run('launchctl', ['bootout', `${domain}/${LAUNCHD_LABEL}`], true);
    run('launchctl', ['bootstrap', domain, info.file]);
  } else {
    mkdirSync(join(homedir(), '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(info.file, systemdUnit(paths), { mode: 0o644 });
    run('systemctl', ['--user', 'daemon-reload']);
    run('systemctl', ['--user', 'enable', '--now', SYSTEMD_UNIT]);
  }
  return { ...info, installed: true };
}

export function uninstallService(): ServiceInfo {
  const info = serviceInfo();
  if (info.kind === 'launchd') {
    run('launchctl', ['bootout', `gui/${userInfo().uid}/${LAUNCHD_LABEL}`], true);
  } else {
    run('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT], true);
  }
  rmSync(info.file, { force: true });
  if (info.kind === 'systemd') run('systemctl', ['--user', 'daemon-reload'], true);
  return { ...info, installed: false };
}
