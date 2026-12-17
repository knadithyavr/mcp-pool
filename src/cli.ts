#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { userInfo } from 'node:os';
import { parseArgs } from 'node:util';
import {
  ClaudeBackup,
  claudeConfigPath,
  claudeMcp,
  isPooledEntry,
  isStdio,
  localShadows,
  pooledEntry,
  readClaudeConfig,
  revertFromPool,
  switchToPool,
  toPoolEntry,
  userServers,
} from './claude.js';
import {
  ConfigError,
  loadConfig,
  parseConfig,
  resolveSpawnSpec,
  saveConfig,
  SERVER_NAME_PATTERN,
  type PoolConfig,
  type ServerConfigInput,
} from './config.js';
import { startBridge } from './connect.js';
import {
  DaemonNotRunning,
  endpoint,
  getStatus,
  isHealthy,
  reloadDaemon,
  shutdownDaemon,
  startInBackground,
  tail,
  waitUntilStopped,
  type Endpoint,
} from './control.js';
import { Daemon } from './daemon.js';
import { formatStatus } from './format.js';
import { serverPath } from './http.js';
import { resolvePaths, type PoolPaths } from './paths.js';
import { installService, serviceInfo, ServiceUnsupported, uninstallService } from './service.js';
import { VERSION } from './version.js';

const HELP = `mcp-pool ${VERSION}: share MCP servers across AI coding sessions

Usage: mcp-pool <command> [options]

Daemon
  daemon                      Run the daemon in the foreground
  start                       Start the daemon in the background
  stop                        Stop the daemon
  restart                     Restart the daemon (uses the OS service if installed)
  status [--json]             Show servers, processes and sessions
  reload                      Apply config.json changes without a restart
  service install|uninstall|status
                              Run the daemon at login (launchd on macOS, systemd on Linux)

Servers
  list                        Show configured servers
  add <name> [options] -- <command> [args...]
        --mode shared|per-session   --idle <seconds>   --max <instances>
        --env KEY=VALUE (repeatable) --description <text>
  remove <name>               Remove a server from the pool
  url <name>                  Print a server's HTTP endpoint
  token                       Print the bearer token for manual client setup
  connect <name>              stdio bridge for clients that cannot use HTTP

Claude Code
  setup [--yes]               Import, install the service and switch, in one step (dry run without --yes)
  import [names...] [--all] [--force]
                              Copy stdio servers from Claude Code's user config into the pool
  switch [names...] [--all] [--dry-run]
                              Point Claude Code at the pooled servers
  revert [names...] [--all]   Restore Claude Code's original entries

Diagnostics
  doctor                      Check the installation end to end
  logs [name] [-n <lines>]    Show the daemon log, or one server's stderr
  config path|validate        Show or validate the config file

Environment: MCP_POOL_HOME (default ~/.mcp-pool)
`;

class UsageError extends Error {}

const out = (text = '') => process.stdout.write(text + '\n');

function load(paths: PoolPaths): PoolConfig {
  return loadConfig(paths.config);
}

type RawConfig = { daemon?: unknown; servers: Record<string, ServerConfigInput> };

/** Config file contents as written by the user, so edits do not fill the file with defaults. */
function readRaw(paths: PoolPaths): RawConfig {
  load(paths); // validates
  if (!existsSync(paths.config)) return { servers: {} };
  const { $schema: _schema, ...raw } = JSON.parse(readFileSync(paths.config, 'utf8')) as RawConfig & {
    $schema?: string;
  };
  return { ...raw, servers: raw.servers ?? {} };
}

function writeRaw(paths: PoolPaths, raw: RawConfig): void {
  parseConfig(raw); // validate before writing
  saveConfig(paths.config, raw);
}

async function reloadIfRunning(ep: Endpoint): Promise<void> {
  if (!(await isHealthy(ep.baseUrl))) {
    out('Daemon is not running; changes apply when it starts.');
    return;
  }
  const r = await reloadDaemon(ep);
  const parts = [
    r.added.length && `added ${r.added.join(', ')}`,
    r.changed.length && `updated ${r.changed.join(', ')}`,
    r.removed.length && `removed ${r.removed.join(', ')}`,
  ].filter(Boolean);
  out(`Daemon reloaded${parts.length ? `: ${parts.join('; ')}` : ''}.`);
  for (const [name, error] of Object.entries(r.errors)) out(`  ${name}: ${error}`);
}

function namesFrom(positionals: string[], all: boolean, available: string[], what: string): string[] {
  if (all) return available;
  if (positionals.length === 0) throw new UsageError(`name the ${what} to use, or pass --all`);
  return positionals;
}

// ------------------------------------------------------------------ commands

async function cmdDaemon(paths: PoolPaths): Promise<void> {
  const daemon = new Daemon({ paths, foreground: process.stderr.isTTY, handleSignals: true });
  try {
    await daemon.start();
  } catch (err) {
    if (/already running/.test((err as Error).message)) {
      process.stderr.write(`mcp-pool: ${(err as Error).message}\n`);
      process.exit(0); // Not a failure: a service manager should not retry.
    }
    throw err;
  }
  process.stderr.write(`mcp-pool ${VERSION} listening on ${daemon.baseUrl} (${daemon.pools.size} servers)\n`);
  await daemon.stopped;
  process.exit(0);
}

async function cmdStart(paths: PoolPaths, ep: Endpoint): Promise<void> {
  if (await isHealthy(ep.baseUrl)) {
    out(`Daemon already running at ${ep.baseUrl}.`);
    return;
  }
  await startInBackground(paths, ep);
  out(`Daemon started at ${ep.baseUrl}.`);
}

async function cmdStop(paths: PoolPaths, ep: Endpoint): Promise<void> {
  if (!(await isHealthy(ep.baseUrl))) {
    out('Daemon is not running.');
    return;
  }
  await shutdownDaemon(ep);
  out((await waitUntilStopped(paths, ep.baseUrl)) ? 'Daemon stopped.' : 'Daemon is still shutting down.');
}

async function cmdRestart(paths: PoolPaths, ep: Endpoint): Promise<void> {
  let service: ReturnType<typeof serviceInfo> | undefined;
  try {
    service = serviceInfo();
  } catch {
    service = undefined;
  }
  if (service?.installed) {
    if (service.kind === 'launchd') {
      spawnSync('launchctl', ['kickstart', '-k', `gui/${userInfo().uid}/com.mcp-pool.daemon`], {
        stdio: 'inherit',
      });
    } else {
      spawnSync('systemctl', ['--user', 'restart', 'mcp-pool.service'], { stdio: 'inherit' });
    }
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !(await isHealthy(ep.baseUrl)))
      await new Promise((r) => setTimeout(r, 200));
    out(
      (await isHealthy(ep.baseUrl))
        ? 'Daemon restarted (service).'
        : 'Service restarted, but the daemon is not answering yet.',
    );
    return;
  }
  await cmdStop(paths, ep);
  await cmdStart(paths, ep);
}

async function cmdStatus(ep: Endpoint, json: boolean): Promise<void> {
  const status = await getStatus(ep);
  out(json ? JSON.stringify(status, null, 2) : formatStatus(status));
}

async function cmdReload(ep: Endpoint): Promise<void> {
  if (!(await isHealthy(ep.baseUrl))) throw new DaemonNotRunning(ep.baseUrl);
  await reloadIfRunning(ep);
}

function cmdList(paths: PoolPaths): void {
  const config = load(paths);
  const names = Object.keys(config.servers);
  if (names.length === 0) {
    out(`No servers in ${paths.config}.`);
    return;
  }
  for (const [name, s] of Object.entries(config.servers)) {
    const flags = [s.mode, s.enabled ? '' : 'disabled', s.maxInstances > 1 ? `max ${s.maxInstances}` : '']
      .filter(Boolean)
      .join(', ');
    out(`${name}  (${flags})\n  ${[s.command, ...s.args].join(' ')}`);
  }
}

async function cmdAdd(paths: PoolPaths, ep: Endpoint, argv: string[]): Promise<void> {
  const split = argv.indexOf('--');
  if (split === -1) throw new UsageError('usage: mcp-pool add <name> [options] -- <command> [args...]');
  const { values, positionals } = parseArgs({
    args: argv.slice(0, split),
    allowPositionals: true,
    options: {
      mode: { type: 'string' },
      idle: { type: 'string' },
      max: { type: 'string' },
      env: { type: 'string', multiple: true },
      description: { type: 'string' },
      force: { type: 'boolean' },
    },
  });
  const [name] = positionals;
  const [command, ...args] = argv.slice(split + 1);
  if (!name || !command) throw new UsageError('usage: mcp-pool add <name> [options] -- <command> [args...]');
  if (!SERVER_NAME_PATTERN.test(name)) throw new UsageError(`invalid server name "${name}"`);
  const raw = readRaw(paths);
  if (raw.servers[name] && !values.force)
    throw new UsageError(`"${name}" already exists (use --force to replace it)`);
  const entry: ServerConfigInput = { command, args };
  if (values.mode) entry.mode = values.mode as 'shared' | 'per-session';
  if (values.idle) entry.idleTimeoutSec = Number(values.idle);
  if (values.max) entry.maxInstances = Number(values.max);
  if (values.description) entry.description = values.description;
  if (values.env) {
    entry.env = Object.fromEntries(
      values.env.map((pair) => {
        const i = pair.indexOf('=');
        if (i <= 0) throw new UsageError(`--env expects KEY=VALUE, got "${pair}"`);
        return [pair.slice(0, i), pair.slice(i + 1)];
      }),
    );
  }
  raw.servers[name] = entry;
  writeRaw(paths, raw);
  out(`Added "${name}" (${entry.mode ?? 'shared'}).`);
  await reloadIfRunning(ep);
  out(`Use it from Claude Code: mcp-pool switch ${name}`);
}

async function cmdRemove(paths: PoolPaths, ep: Endpoint, name: string | undefined): Promise<void> {
  if (!name) throw new UsageError('usage: mcp-pool remove <name>');
  const raw = readRaw(paths);
  if (!raw.servers[name]) throw new UsageError(`no server named "${name}"`);
  delete raw.servers[name];
  writeRaw(paths, raw);
  out(`Removed "${name}" from the pool.`);
  await reloadIfRunning(ep);
  const claudeEntry = userServers(readClaudeConfig())[name];
  if (isPooledEntry(claudeEntry, ep, name))
    out(`Claude Code still points at it; run: mcp-pool revert ${name}`);
}

async function cmdImport(paths: PoolPaths, ep: Endpoint, argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { all: { type: 'boolean' }, force: { type: 'boolean' } },
  });
  const claude = userServers(readClaudeConfig());
  const candidates = Object.keys(claude).filter((n) => isStdio(claude[n]!));
  const names = namesFrom(positionals, values.all ?? false, candidates, 'servers');
  const raw = readRaw(paths);
  let changed = 0;
  for (const name of names) {
    const entry = claude[name];
    if (!entry) {
      out(`- ${name}: not in Claude Code's user config (${claudeConfigPath()})`);
      continue;
    }
    if (!isStdio(entry)) {
      out(`- ${name}: skipped, it is a ${entry.type} server (already shared by nature)`);
      continue;
    }
    if (raw.servers[name] && !values.force) {
      out(`- ${name}: already in the pool (use --force to overwrite)`);
      continue;
    }
    raw.servers[name] = toPoolEntry(name, entry);
    changed++;
    out(`+ ${name}: ${raw.servers[name]!.mode}  ${[entry.command, ...(entry.args ?? [])].join(' ')}`);
  }
  if (changed === 0) return;
  writeRaw(paths, raw);
  out(`\nSaved ${changed} server${changed === 1 ? '' : 's'} to ${paths.config}.`);
  out('Check the modes: "per-session" for anything holding state (browsers, REPLs), "shared" otherwise.');
  await reloadIfRunning(ep);
  out('Next: mcp-pool switch --all');
}

async function cmdSwitch(paths: PoolPaths, ep: Endpoint, argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { all: { type: 'boolean' }, 'dry-run': { type: 'boolean' } },
  });
  const config = load(paths);
  const names = namesFrom(positionals, values.all ?? false, Object.keys(config.servers), 'servers');
  const claudeConfig = readClaudeConfig();
  const claude = userServers(claudeConfig);
  const backup = new ClaudeBackup(paths.claudeBackup);
  const dry = values['dry-run'] ?? false;
  if (!dry && !(await isHealthy(ep.baseUrl))) {
    out(
      `Warning: the daemon is not running at ${ep.baseUrl}. Start it (mcp-pool start, or mcp-pool service install).\n`,
    );
  }
  for (const name of names) {
    if (!config.servers[name]) {
      out(`- ${name}: not in the pool (mcp-pool import ${name})`);
      continue;
    }
    const current = claude[name];
    if (isPooledEntry(current, ep, name)) {
      out(`= ${name}: already uses the pool`);
      continue;
    }
    if (current && !isStdio(current)) {
      out(`- ${name}: skipped, Claude Code has a ${current.type} server with this name`);
      continue;
    }
    if (dry) {
      out(`~ ${name}: would point Claude Code at ${ep.baseUrl}${serverPath(name)}`);
      continue;
    }
    if (current) {
      switchToPool(name, current, ep, backup);
    } else {
      claudeMcp(['add-json', name, JSON.stringify(pooledEntry(name, ep)), '--scope', 'user']);
    }
    out(`✓ ${name}: Claude Code now uses the pool`);
  }
  const shadows = names.flatMap((n) => localShadows(claudeConfig, n).map((path) => ({ name: n, path })));
  if (shadows.length > 0) {
    out('\nThese projects define their own copy, which Claude Code prefers over the pooled one:');
    for (const s of shadows)
      out(`  ${s.name} in ${s.path}\n    fix: (cd '${s.path}' && claude mcp remove ${s.name} --scope local)`);
  }
  if (!dry) out('\nNew Claude Code sessions pick this up; in a running session use /mcp to reconnect.');
}

async function cmdRevert(paths: PoolPaths, ep: Endpoint, argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { all: { type: 'boolean' } },
  });
  const backup = new ClaudeBackup(paths.claudeBackup);
  const claude = userServers(readClaudeConfig());
  const pooled = Object.keys(claude).filter((n) => isPooledEntry(claude[n], ep, n));
  const names = namesFrom(
    positionals,
    values.all ?? false,
    [...new Set([...backup.names(), ...pooled])],
    'servers',
  );
  for (const name of names) {
    if (backup.get(name)) {
      revertFromPool(name, backup);
      out(`✓ ${name}: restored Claude Code's original entry`);
    } else if (isPooledEntry(claude[name], ep, name)) {
      claudeMcp(['remove', name, '--scope', 'user']);
      out(`✓ ${name}: removed the pooled entry (there was no original to restore)`);
    } else {
      out(`- ${name}: nothing to revert`);
    }
  }
}

async function cmdService(paths: PoolPaths, ep: Endpoint, action: string | undefined): Promise<void> {
  if (action === 'install') {
    if (await isHealthy(ep.baseUrl)) {
      await shutdownDaemon(ep).catch(() => {});
      await waitUntilStopped(paths, ep.baseUrl);
    }
    const info = installService(paths);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !(await isHealthy(ep.baseUrl)))
      await new Promise((r) => setTimeout(r, 200));
    const healthy = await isHealthy(ep.baseUrl);
    out(`Installed ${info.kind} service: ${info.file}`);
    out(
      healthy
        ? `Daemon running at ${ep.baseUrl}.`
        : `Daemon not answering yet; see ${join(paths.logsDir, 'service.log')}`,
    );
    return;
  }
  if (action === 'uninstall') {
    const info = uninstallService();
    out(`Removed ${info.kind} service (${info.file}).`);
    return;
  }
  if (action === 'status' || action === undefined) {
    const info = serviceInfo();
    out(`${info.kind}: ${info.installed ? `installed (${info.file})` : 'not installed'}`);
    out(`daemon: ${(await isHealthy(ep.baseUrl)) ? `running at ${ep.baseUrl}` : 'not running'}`);
    return;
  }
  throw new UsageError('usage: mcp-pool service install|uninstall|status');
}

async function cmdSetup(paths: PoolPaths, ep: Endpoint, yes: boolean): Promise<void> {
  const claude = userServers(readClaudeConfig());
  const config = load(paths);
  const toImport = Object.keys(claude).filter((n) => isStdio(claude[n]!) && !config.servers[n]);
  let service: ReturnType<typeof serviceInfo> | undefined;
  try {
    service = serviceInfo();
  } catch {
    service = undefined;
  }
  out('Plan:');
  out(
    toImport.length
      ? `  1. Import ${toImport.length} stdio servers from Claude Code:\n${toImport
          .map((n) => `       ${n} (${toPoolEntry(n, claude[n]!).mode})`)
          .join('\n')}`
      : '  1. Import: nothing new to import',
  );
  out(
    service
      ? `  2. ${service.installed ? 'Reinstall' : 'Install'} the ${service.kind} service`
      : '  2. Start the daemon (no service manager on this OS)',
  );
  out(
    '  3. Point Claude Code at every pooled server (originals are backed up; undo with `mcp-pool revert --all`)',
  );
  if (!yes) {
    out('\nRun `mcp-pool setup --yes` to apply. Review modes afterwards in ' + paths.config);
    return;
  }
  out('');
  if (toImport.length) await cmdImport(paths, ep, toImport);
  if (service) await cmdService(paths, ep, 'install');
  else await cmdStart(paths, ep);
  out('');
  await cmdSwitch(paths, ep, ['--all']);
}

function findOnPath(command: string): string | undefined {
  if (isAbsolute(command)) return existsSync(command) ? command : undefined;
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    for (const ext of exts) {
      const candidate = join(dir, command + ext);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return undefined;
}

async function cmdDoctor(paths: PoolPaths): Promise<number> {
  let problems = 0;
  const ok = (msg: string) => out(`✓ ${msg}`);
  const warn = (msg: string) => out(`! ${msg}`);
  const bad = (msg: string) => {
    problems++;
    out(`✗ ${msg}`);
  };

  const [major, minor] = process.versions.node.split('.').map(Number) as [number, number];
  if (major > 20 || (major === 20 && minor >= 10)) ok(`Node.js ${process.versions.node}`);
  else bad(`Node.js ${process.versions.node}: version 20.10 or newer is required`);

  let config: PoolConfig;
  try {
    config = load(paths);
    ok(
      `config ${existsSync(paths.config) ? paths.config : '(none yet)'}: ${Object.keys(config.servers).length} servers`,
    );
  } catch (err) {
    bad((err as Error).message);
    return problems;
  }
  for (const [name, server] of Object.entries(config.servers)) {
    try {
      const spec = resolveSpawnSpec(name, server, process.env);
      if (!findOnPath(spec.command)) bad(`${name}: command "${spec.command}" not found on PATH`);
    } catch (err) {
      bad((err as Error).message);
    }
  }

  const ep = endpoint(paths, config);
  if (process.platform !== 'win32' && (statSync(paths.token).mode & 0o077) !== 0)
    bad(`${paths.token} is readable by other users`);
  else ok('token file permissions');

  if (await isHealthy(ep.baseUrl)) {
    const status = await getStatus(ep);
    if (status.version === VERSION)
      ok(`daemon ${status.version} running at ${ep.baseUrl} (pid ${status.pid})`);
    else warn(`daemon runs ${status.version} but the CLI is ${VERSION}; run \`mcp-pool restart\``);
    for (const [name, error] of Object.entries(status.configErrors)) bad(`${name}: ${error}`);
    for (const s of status.servers)
      if (s.lastError) warn(`${s.name}: last error: ${s.lastError.split('\n')[0]}`);
  } else {
    bad(`daemon not reachable at ${ep.baseUrl} (mcp-pool start, or mcp-pool service install)`);
  }

  try {
    const info = serviceInfo();
    if (info.installed) ok(`${info.kind} service installed`);
    else warn(`no ${info.kind} service; the daemon will not start at login (mcp-pool service install)`);
  } catch (err) {
    if (err instanceof ServiceUnsupported) warn(err.message);
  }

  const claudeConfig = readClaudeConfig();
  const claude = userServers(claudeConfig);
  for (const name of Object.keys(config.servers)) {
    const entry = claude[name];
    if (isPooledEntry(entry, ep, name)) {
      const shadows = localShadows(claudeConfig, name);
      if (shadows.length)
        warn(`${name}: pooled, but overridden by project-local entries in ${shadows.join(', ')}`);
      else ok(`${name}: Claude Code uses the pool`);
    } else if (entry) {
      warn(`${name}: Claude Code still starts its own copy (mcp-pool switch ${name})`);
    } else {
      warn(`${name}: not registered in Claude Code (mcp-pool switch ${name})`);
    }
  }
  out(problems ? `\n${problems} problem${problems === 1 ? '' : 's'} found.` : '\nAll checks passed.');
  return problems;
}

function cmdLogs(paths: PoolPaths, argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { n: { type: 'string', short: 'n' } },
  });
  const [name] = positionals;
  const file = name ? join(paths.serverLogsDir, `${name}.log`) : paths.daemonLog;
  out(`# ${file}`);
  out(tail(file, Number(values.n ?? 50)));
}

// ------------------------------------------------------------------ entry point

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    out(HELP);
    return 0;
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    out(VERSION);
    return 0;
  }
  const paths = resolvePaths();
  if (command === 'daemon') {
    await cmdDaemon(paths);
    return 0;
  }
  const config = load(paths);
  const ep = endpoint(paths, config);

  switch (command) {
    case 'start':
      await cmdStart(paths, ep);
      return 0;
    case 'stop':
      await cmdStop(paths, ep);
      return 0;
    case 'restart':
      await cmdRestart(paths, ep);
      return 0;
    case 'status':
      await cmdStatus(ep, rest.includes('--json'));
      return 0;
    case 'reload':
      await cmdReload(ep);
      return 0;
    case 'list':
      cmdList(paths);
      return 0;
    case 'add':
      await cmdAdd(paths, ep, rest);
      return 0;
    case 'remove':
      await cmdRemove(paths, ep, rest[0]);
      return 0;
    case 'url':
      if (!rest[0]) throw new UsageError('usage: mcp-pool url <name>');
      out(ep.baseUrl + serverPath(rest[0]));
      return 0;
    case 'token':
      out(ep.token);
      return 0;
    case 'connect': {
      if (!rest[0]) throw new UsageError('usage: mcp-pool connect <name>');
      if (!(await isHealthy(ep.baseUrl))) await startInBackground(paths, ep);
      const bridge = await startBridge({
        name: rest[0],
        endpoint: ep,
        onLog: (m) => process.stderr.write(`mcp-pool connect: ${m}\n`),
      });
      await bridge.closed;
      return 0;
    }
    case 'setup':
      await cmdSetup(paths, ep, rest.includes('--yes'));
      return 0;
    case 'import':
      await cmdImport(paths, ep, rest);
      return 0;
    case 'switch':
      await cmdSwitch(paths, ep, rest);
      return 0;
    case 'revert':
      await cmdRevert(paths, ep, rest);
      return 0;
    case 'service':
      await cmdService(paths, ep, rest[0]);
      return 0;
    case 'doctor':
      return (await cmdDoctor(paths)) > 0 ? 1 : 0;
    case 'logs':
      cmdLogs(paths, rest);
      return 0;
    case 'config':
      if (rest[0] === 'path' || rest[0] === undefined) out(paths.config);
      else if (rest[0] === 'validate')
        out(`${paths.config} is valid (${Object.keys(config.servers).length} servers).`);
      else throw new UsageError('usage: mcp-pool config path|validate');
      return 0;
    default:
      throw new UsageError(`unknown command "${command}" (see mcp-pool --help)`);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: Error) => {
    const known = err instanceof UsageError || err instanceof ConfigError || err instanceof DaemonNotRunning;
    process.stderr.write(`mcp-pool: ${known ? err.message : (err.stack ?? err.message)}\n`);
    process.exit(err instanceof UsageError ? 2 : 1);
  },
);
