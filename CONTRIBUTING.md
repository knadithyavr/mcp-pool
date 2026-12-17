# Contributing

## Setup

```sh
npm ci
npm run check     # typecheck, lint, format check, build, tests
```

Useful scripts:

| Script               | Purpose                                                               |
| -------------------- | --------------------------------------------------------------------- |
| `npm run build`      | Compile `src/` to `dist/`                                             |
| `npm test`           | Build, then run the vitest suite                                      |
| `npm run test:watch` | Tests in watch mode (run `npm run build` first for the CLI tests)     |
| `npm run lint`       | ESLint                                                                |
| `npm run format`     | Prettier                                                              |
| `npm run schema`     | Regenerate `schema/config.schema.json` after changing `src/config.ts` |

Run a development daemon without touching your real setup:

```sh
MCP_POOL_HOME=/tmp/mcp-pool-dev node dist/cli.js daemon
```

## Tests

- `test/fixtures/fake-server.mjs` is a small MCP server with tools that exercise each behaviour
  (slow calls with progress, crashes, elicitation, list changes, hanging calls).
- `test/pool.test.ts` drives `ServerPool` directly with in-memory sessions.
- `test/daemon.test.ts` and `test/connect.test.ts` go through real HTTP with the official MCP SDK client.
- `test/cli.test.ts` runs the built CLI against a temporary `MCP_POOL_HOME` and `CLAUDE_CONFIG_DIR`.
  It never touches your own configuration.

Every behaviour change needs a test. Bug fixes should start with a failing test.

## Conventions

- TypeScript strict mode, ES modules, Node.js 20.10+ APIs only.
- Few runtime dependencies: currently the MCP SDK and zod. Discuss before adding one.
- Never log message bodies; they can contain credentials.
- User-facing errors say what failed and what to do about it.
- Update `CHANGELOG.md` under "Unreleased" in the same change.

## Releasing

1. Move the "Unreleased" entries in `CHANGELOG.md` under a new version heading.
2. `npm version <major|minor|patch>`.
3. `npm run check && npm pack`, then publish to the internal registry.
