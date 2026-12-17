# Security

## Threat model

mcp-pool runs MCP servers that often hold credentials (database passwords, API tokens) and exposes
them on a local port. The goal is that only the same OS user can use them.

| Concern                                              | Control                                                                                                                                                                                              |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Other machines reaching the daemon                   | Listens on loopback only; the config schema rejects non-loopback hosts.                                                                                                                              |
| Other local users or processes                       | Every request except `/healthz` needs `Authorization: Bearer <token>`. The token is 256 random bits in `~/.mcp-pool/token` (0600), compared in constant time.                                        |
| A web page attacking localhost (DNS rebinding, CSRF) | Requests must carry a loopback `Host` header; requests with a non-loopback `Origin` are refused.                                                                                                     |
| Credentials at rest                                  | `~/.mcp-pool` is 0700; config, token, cache, backups and logs are written 0600.                                                                                                                      |
| Credentials in logs                                  | The daemon log holds metadata (server, session, pid, timings), never request or response bodies. A server's stderr goes to its own log file as written, and its last lines are quoted when it fails. |
| One session influencing another                      | Request ids and progress tokens are rewritten per session; roots are not shared; `logging/setLevel` from one session is not applied to a shared process.                                             |
| OAuth confusion                                      | Authentication failures return 403, not 401, so MCP clients do not try an OAuth flow.                                                                                                                |

The token is stored in Claude Code's own config (`~/.claude.json`, as an HTTP header), which is
already where Claude Code keeps MCP credentials.

## Not in scope

- Isolation between MCP servers. They run as your user with your permissions, as they would when
  Claude Code starts them directly.
- Protection against malware running as your user, which can read the token like any other file you own.

## Reporting a vulnerability

Report privately to the maintainers rather than opening a public issue. Include the version
(`mcp-pool --version`), your OS, and steps to reproduce.
