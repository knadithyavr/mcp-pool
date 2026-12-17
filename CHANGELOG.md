# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-16

### Added

- Daemon serving each configured stdio MCP server over MCP Streamable HTTP at `/s/<name>/mcp`,
  with bearer-token auth and DNS-rebinding protection.
- Shared and per-session modes, lazy start, idle stop, `minInstances`, scale-out with
  `maxInstances` / `scaleUpAt`, crash restart with backoff.
- On-disk cache of `initialize` and list results, invalidated by definition changes and
  `list_changed` notifications.
- Request-id and progress-token rewriting, cancellation forwarding, routing of server→client requests.
- CLI: `daemon`, `start`, `stop`, `restart`, `status`, `reload`, `add`, `remove`, `list`, `url`,
  `token`, `connect`, `setup`, `import`, `switch`, `revert`, `service`, `doctor`, `logs`, `config`.
- Claude Code integration through the `claude mcp` CLI, with backup and revert of original entries.
- launchd (macOS) and systemd (Linux) user services.
- JSON Schema for `config.json`.
