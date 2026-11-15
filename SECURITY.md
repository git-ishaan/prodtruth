# Security policy

## Reporting a vulnerability

Please **do not** open a public issue. Use GitHub's private vulnerability reporting: on the repository, go to **Security → Report a vulnerability**. You'll get a reply within a week.

## Scope

prodtruth reads telemetry with read-only queries, using tokens from environment variables named in `prodtruth.json` (the file holds names, never values). It keeps only aggregates and code locations from Sentry events, never messages or context. Backend results are cached in `~/.cache/prodtruth/`. The MCP server runs on stdio, started by your agent; it opens no network port.

Especially welcome: ways to get event payloads or personal data into the cache or tool results, to make prodtruth write to a telemetry backend, to leak a token into output or the cache, or to make the Action run untrusted input as shell code.

## Supported versions

Security fixes are released for the latest minor version.
