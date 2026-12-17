# mcp-pool

**One copy of each MCP server, shared by every AI coding session on your machine.**

MCP clients such as Claude Code start a private copy of every configured stdio MCP server for
each session. Ten sessions with five servers means fifty processes, each started from scratch
and each paying the full startup cost. mcp-pool runs those servers once, behind a small
local daemon, and lets every session use them.

```
 Claude Code session 1 ─┐
 Claude Code session 2 ─┼── HTTP (127.0.0.1, bearer token) ──▶ mcp-pool daemon ──▶ one process per server
 Claude Code session N ─┘                                       (cache, lazy start, idle stop)
```

What you get:

- **Shared processes.** Sessions connect over MCP Streamable HTTP; there is no per-session process at all.
- **Instant tool lists.** `initialize` and `tools/list` are answered from a cache on disk, so a new
  session sees its tools in milliseconds and nothing starts until a tool is actually called.
- **Started and stopped by traffic.** Servers start on the first call, stop after an idle timeout, and in
  `shared` mode can scale out to more processes under load.
- **Safe for stateful servers.** `per-session` mode gives each session its own process (browsers, REPLs)
  while still using the cache and idle stop.
- **Same tool names.** Each pooled server keeps its name in Claude Code, so tools stay
  `mcp__<server>__<tool>` and existing permission rules keep working.
- **Crash handling.** A crashed server fails its in-flight calls with the reason (its last stderr lines)
  and restarts on the next call, with backoff if it keeps failing.

Measured on a developer Mac (first session → every later session, time to a usable tool list):

| Server                  | Before (per session) | Through mcp-pool |
| ----------------------- | -------------------- | ---------------- |
| visamcphub (264 tools)  | 5.8 s                | 31 ms            |
| llm-council (uv/python) | 7.0 s                | 22 ms            |
| chrome-devtools-mcp     | 4.3 s                | 15 ms            |
| mysql MCP server (node) | 1.1 s                | 15 ms            |

## Requirements

- Node.js 20.10 or newer
- macOS or Linux (Windows works in the foreground but has no service integration yet)
- For the Claude Code commands: the `claude` CLI on `PATH`

## Install

```sh
git clone https://github.com/knadithyavr/mcp-pool.git && cd mcp-pool
npm ci && npm run build
npm install -g .          # puts `mcp-pool` on PATH
```

## Quick start with Claude Code

```sh
mcp-pool setup            # dry run: shows what it will import, install and switch
mcp-pool setup --yes      # do it
mcp-pool status
```

`setup` does three things, each of which you can also run on its own:

1. `mcp-pool import --all` copies the stdio servers from Claude Code's user config into
   `~/.mcp-pool/config.json`, guessing `per-session` for browsers and REPLs and `shared` for everything else.
2. `mcp-pool service install` runs the daemon at login (launchd on macOS, systemd on Linux).
3. `mcp-pool switch --all` re-registers each server in Claude Code as an HTTP server pointing at the
   daemon. The original entries are saved; `mcp-pool revert --all` puts them back.

New Claude Code sessions use the pool straight away. In a session that is already open, run `/mcp` and
reconnect the server.

**Review the modes** after importing (`mcp-pool list`). Anything that keeps state between calls (a
browser, a REPL, a server that remembers a working directory) must be `per-session`.

## Usage guide

### 1. Start and stop the daemon

```sh
mcp-pool service install    # recommended: starts at login and restarts if it crashes
mcp-pool start              # or start it just for now, in the background
mcp-pool stop
mcp-pool restart
mcp-pool status             # is it running, and what is each server doing?
```

You don't start or stop individual servers yourself. Each one starts on its first tool call and
stops after its idle timeout (`idleTimeoutSec`).

### 2. Add a server to the pool

Pick one of three ways:

```sh
# a) Copy a server you already have in Claude Code
mcp-pool import mysql-dev            # or: mcp-pool import --all

# b) Add a new one: options first, then -- and the command that starts the server
mcp-pool add mysql-dev --env MYSQL_HOST=db-dev -- node /opt/mcp/mysql-mcp-server/server.js
mcp-pool add browser --mode per-session -- npx -y chrome-devtools-mcp@1.16.0

# c) Edit ~/.mcp-pool/config.json by hand (see Configuration), then apply it
mcp-pool reload
```

Check the result with `mcp-pool list`. If the daemon is running, `import` and `add` apply the change
straight away.

### 3. Connect it to Claude Code

```sh
mcp-pool switch mysql-dev            # or: mcp-pool switch --all
mcp-pool doctor                      # confirms Claude Code now uses the pool
```

`switch` replaces the server's entry in Claude Code's user config with an HTTP entry that points at
the daemon, keeping the same name, and saves the original. New sessions use the pool straight away.
In a session that is already open, run `/mcp` and reconnect the server.

If a project has its own entry with the same name, Claude Code uses that one instead. `switch` lists
these entries and the command to remove them.

### 4. Turn a server off, or remove it

- **Pause it:** set `"enabled": false` on the server in `config.json`, then run `mcp-pool reload`.
  Claude Code shows the server as failed until you set it back to `true` and reload.
- **Remove it:** `mcp-pool revert mysql-dev` gives Claude Code back its original entry, then
  `mcp-pool remove mysql-dev` deletes it from the pool.

### 5. Undo everything

```sh
mcp-pool revert --all                # Claude Code gets back all its original entries
mcp-pool service uninstall           # or mcp-pool stop, if you never installed the service
```

## Configuration

`~/.mcp-pool/config.json` (override the directory with `MCP_POOL_HOME`). The file references a JSON
Schema, so editors offer completion and validation.

```json
{
  "servers": {
    "mysql-dev": {
      "command": "node",
      "args": ["/opt/mcp/mysql-mcp-server/server.js"],
      "env": { "MYSQL_HOST": "db-dev", "MYSQL_PASSWORD": "${MYSQL_DEV_PASSWORD}" },
      "idleTimeoutSec": 900
    },
    "chrome-devtools": {
      "command": "npx",
      "args": ["-y", "chrome-devtools-mcp@1.16.0"],
      "mode": "per-session"
    }
  }
}
```

| Field               | Default        | Meaning                                                                                    |
| ------------------- | -------------- | ------------------------------------------------------------------------------------------ |
| `command`, `args`   | required, `[]` | Process to run. `${VAR}`, `${VAR:-default}` and a leading `~/` are expanded.               |
| `env`               | `{}`           | Extra environment, merged over the daemon's environment.                                   |
| `cwd`               | home directory | Working directory of the process.                                                          |
| `mode`              | `shared`       | `shared`: one process for all sessions. `per-session`: one process per session.            |
| `idleTimeoutSec`    | 600 / 1800     | Stop a process after this long without calls (`shared` / `per-session`). `0` = never.      |
| `minInstances`      | 0              | `shared` only: processes kept running even when idle.                                      |
| `maxInstances`      | 1              | `shared` only: allow more processes under load. Only for servers that keep no state.       |
| `scaleUpAt`         | 4              | `shared` only: start another process when every running one has this many calls in flight. |
| `startupTimeoutSec` | 60             | Time allowed to answer `initialize`.                                                       |
| `enabled`           | true           | Set to false to keep an entry without serving it.                                          |
| `description`       |                | Shown by `mcp-pool list` and `status`.                                                     |

Daemon settings live under `"daemon"`: `port` (47821), `host` (`127.0.0.1`), `logLevel` (`info`) and
`sessionTtlHours` (168). Apply changes with `mcp-pool reload`; unaffected servers keep running.

### Choosing a mode

| Server keeps…                                    | Mode          | Examples                                    |
| ------------------------------------------------ | ------------- | ------------------------------------------- |
| nothing between calls                            | `shared`      | database query servers, API proxies, search |
| a browser, REPL or other live state              | `per-session` | chrome-devtools, playwright, notebooks      |
| per-workspace context (roots, current directory) | `per-session` | filesystem or git servers scoped to a repo  |

In `shared` mode mcp-pool does not pass a session's roots to the server, and a server→client request
(for example an elicitation) is only delivered when exactly one session has a call in flight on that
process. Use `per-session` for servers that depend on either.

## Commands

| Command                                       | What it does                                                                      |
| --------------------------------------------- | --------------------------------------------------------------------------------- |
| `mcp-pool status [--json]`                    | Servers, processes, active sessions, calls and cache hits                         |
| `mcp-pool start` / `stop` / `restart`         | Control a background daemon (`restart` uses the service if installed)             |
| `mcp-pool daemon`                             | Run in the foreground (what the service runs)                                     |
| `mcp-pool reload`                             | Apply config changes                                                              |
| `mcp-pool add <name> [opts] -- <cmd...>`      | Add a server (`--mode`, `--idle`, `--max`, `--env K=V`, `--description`)          |
| `mcp-pool remove <name>` / `list`             | Manage servers                                                                    |
| `mcp-pool import` / `switch` / `revert`       | Move servers between Claude Code and the pool                                     |
| `mcp-pool service install\|uninstall\|status` | Run at login                                                                      |
| `mcp-pool doctor`                             | End-to-end checks: config, commands on PATH, daemon, service, Claude Code entries |
| `mcp-pool logs [name] [-n N]`                 | Daemon log, or one server's stderr                                                |
| `mcp-pool url <name>` / `token`               | A server's endpoint and the bearer token, for registering it by hand              |
| `mcp-pool connect <name>`                     | stdio bridge to a pooled server (starts the daemon if needed)                     |

## Troubleshooting

- **`mcp-pool doctor`** checks most problems and prints the fix.
- **A server fails to start under the service but works in a terminal.** The service has the `PATH`
  captured at `service install` time. Re-run `mcp-pool service install` from a shell where the command
  works, or use an absolute `command`.
- **Claude Code still starts its own copy.** A project-local entry with the same name takes precedence.
  `mcp-pool switch` and `doctor` list these with the command to remove them.
- **Port in use.** Set `daemon.port` in the config, then `mcp-pool switch --all` again so Claude Code
  gets the new URLs.
- **Logs:** `~/.mcp-pool/logs/daemon.log` (JSON lines) and `~/.mcp-pool/logs/servers/<name>.log`
  (each server's stderr).

## Limitations

- Claude Code does not close its HTTP session when it exits, so sessions are forgotten after
  `sessionTtlHours` rather than immediately. Status therefore shows sessions active in the last 15 minutes.
- A `per-session` process that hits its idle timeout is stopped, and its state is lost. Raise
  `idleTimeoutSec` (or set 0) for servers where that matters.
- Sharing saves processes, memory and startup time. It does not reduce the number of tools
  a session sees, and so does not save context tokens.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Security
model and reporting: [SECURITY.md](SECURITY.md).
