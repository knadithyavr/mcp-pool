# Architecture

## Components

| Module            | Responsibility                                                                   |
| ----------------- | -------------------------------------------------------------------------------- |
| `src/daemon.ts`   | Process lifetime: pid lock, token, one `ServerPool` per server, reload, shutdown |
| `src/http.ts`     | MCP Streamable HTTP endpoint per server (`/s/<name>/mcp`), control API, auth     |
| `src/pool.ts`     | The router: caching, lazy start, id/token rewriting, scaling, idle stop, crashes |
| `src/upstream.ts` | One child process speaking newline-delimited JSON-RPC over stdio                 |
| `src/cache.ts`    | On-disk cache of `initialize` and list results, keyed by the server definition   |
| `src/connect.ts`  | stdio ↔ HTTP bridge for stdio-only clients, with transparent re-initialize       |
| `src/claude.ts`   | Claude Code config import/switch/revert (through the `claude mcp` CLI)           |
| `src/service.ts`  | launchd / systemd user service                                                   |
| `src/cli.ts`      | Command-line interface                                                           |

The router (`ServerPool`) is transport-independent: it talks to `ClientSession` objects with a
`send(message, relatedRequestId?)` method. HTTP sessions and the in-memory sessions used by the tests
both implement it.

## Request flow

```
client request ──▶ HttpFrontend (auth, Host/Origin check, session lookup)
                      │
                      ▼
                 ServerPool.handleClientMessage
                      ├─ ping, logging/setLevel (shared) ─────────▶ answered locally
                      ├─ initialize, */list ── cache hit ─────────▶ answered from cache
                      └─ everything else ──▶ acquire() a ready Instance
                                               (start one if none; scale out if all busy)
                                             rewrite id → pool-unique number
                                             rewrite progressToken → pool-unique string
                                             write to the process's stdin
process response ──▶ map id back ──▶ cache list results ──▶ client.send(response, originalId)
```

### Message rules

| Message                                 | shared mode                                         | per-session mode  |
| --------------------------------------- | --------------------------------------------------- | ----------------- |
| `initialize`                            | cache, else first process's result                  | same              |
| `notifications/initialized` from client | dropped (the pool did its own handshake)            | dropped           |
| `notifications/cancelled` from client   | forwarded with the rewritten id; slot freed         | same              |
| other client notifications              | dropped                                             | forwarded         |
| `notifications/progress` from server    | to the requesting session, original token           | same              |
| `notifications/*/list_changed`          | cache invalidated, sent to all sessions             | sent to the owner |
| `notifications/message` (server logs)   | daemon log only                                     | forwarded         |
| server→client request (elicitation, …)  | to the only session with work in flight, else error | to the owner      |
| server `ping`                           | answered by the pool                                | same              |

Capabilities passed to a shared process exclude `roots`: one session's workspace must not leak into
another's.

## Process lifecycle

```
          first call             initialize OK
 none ───────────────▶ starting ───────────────▶ ready ──idle timeout──▶ stopping ──▶ stopped
                          │                        │
                          │ failure                │ crash
                          ▼                        ▼
                  backoff: 0, 1, 2, 4 … 60 s  in-flight calls fail with stderr tail
```

- Processes run in their own process group, so wrappers (`npx`, `uv`, shell scripts) are stopped with
  their children. Stop sequence: close stdin, then SIGTERM after 2 s, then SIGKILL after 4 s.
- A start failure or a crash within 30 s of becoming ready counts as a failure. After 60 s of stable
  uptime the failure count resets.
- After a restart the pool re-reads the cached lists and sends `list_changed` if they changed.
- On `reload`, a server whose definition changed has its processes marked _retiring_: they finish
  their in-flight calls, take no new ones, and stop. The cache for the old definition is discarded.

## Caching

The cache file `~/.mcp-pool/cache/<server>.json` stores the `initialize` result and list results
(`tools/list`, `prompts/list`, `resources/list`, `resources/templates/list`). Its key is a hash of
the resolved command, args, env and cwd. Changing any of these, or an environment variable they
reference, starts a fresh cache. Paginated list pages are cached per cursor but only first pages are
refreshed after a restart.

## HTTP sessions

Each MCP session is one `StreamableHTTPServerTransport` from the official SDK, which implements
the transport rules: session ids, SSE streams, and response routing via `relatedRequestId`. Unknown
session ids get 404, which per the MCP specification tells the client to initialize again. This is
how clients recover after a daemon restart. Sessions idle for longer than `sessionTtlHours` are
closed.

## Security model

See [SECURITY.md](../SECURITY.md).
