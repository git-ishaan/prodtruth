# prodtruth

**Give your coding agent production facts about each function: how often it runs, how often it fails, and whether anything calls it at all.**

```
$ prodtruth facts src/billing/charge.ts#chargeCard
src/billing/charge.ts#chargeCard  (lines 3–7)  🔥 hot ⚠️ error-prone
  28,770 calls/min (580,000,000 total) · 0.21% errors (1,218,000) · p95 180 ms
  2026-11-01 to 2026-11-15 (14 days) · span-import · release v1.0.0 (2 commits since this release; this file changed since then, so the facts may describe older code)
  Hot path (about 28,770 calls/min). Keep behavior identical, add or run tests before refactoring, and measure before "optimizing". Error-prone (0.21% of calls fail, about 87,000 errors/day). Read the top issues before changing error handling here.
```

<sub>Real output on the fixture service from the tests: made-up telemetry, one commit after the release.</sub>

```bash
npx prodtruth init
```

## What it shows you

- **Hot paths:** the functions that handle real traffic, so agents don't casually refactor them.
- **Error-prone functions,** with their top Sentry issues, before an agent touches the error handling.
- **Unobserved code,** always with the caveat: no calls in the window isn't proof it's unused (cron jobs, rare paths, flags).
- **PR impact:** "this PR touches 1 hot path and 2 error-prone functions", including functions it deletes, as a comment on the PR.
- **Every fact carries its window, source and release,** with a warning when the code changed since that release.

## Privacy

prodtruth reads aggregates with read-only API calls. It never writes to your telemetry systems, and tokens come only from environment variables. Event payloads (messages, breadcrumbs, user context) are never cached or returned; only titles, links, counts and code locations are. Everything runs on your machine. No telemetry of its own.

## Supported inputs

| Source | How |
|---|---|
| Any tracing backend | Export span statistics (file, function, calls, errors, …) as CSV or JSON |
| Sentry | Issues and their latest events, attributed to the innermost in-app frame |
| Tempo, Datadog, Honeycomb | Direct queries grouped by the OpenTelemetry `code.*` attributes (tested against their documented APIs with fakes; not yet against live accounts) |

Code: TypeScript/JavaScript (with source maps), Python, Go, Rust, Java/Kotlin. It works with any MCP client, and needs Node.js 22.18+ and git. Tested on macOS, Linux and Windows.

## Configuration

`prodtruth init` writes `prodtruth.json`:

```json
{
  "import": ["telemetry/spans.csv"],
  "sentry": { "org": "acme", "project": "api", "tokenEnv": "SENTRY_AUTH_TOKEN" },
  "pathMap": [{ "from": "/app/", "to": "" }],
  "thresholds": { "hotTopShare": 0.05, "hotPerMinute": 1000, "errorRate": 0.01, "errorsPerDay": 100 },
  "cacheTtlSeconds": 3600
}
```

Then add the server to your agent: `claude mcp add prodtruth -- npx -y prodtruth serve`. It exposes four tools: `get_runtime_facts`, `list_hot_paths`, `list_unobserved` and `pr_impact`. Its instructions tell the agent to check facts before deleting, refactoring or changing error handling. A GitHub Action posts the PR comment. The [usage guide](docs/guide.md) has the import format, every option and troubleshooting.

## How it works

1. **Load:** span-stat files and backend queries become per-function observations (cached for an hour).
2. **Map:** deployed paths and runtime names (`/app/src/a.ts`, `pkg.(*T).M`, `module.Class.method`, minified frames via source maps) are matched to functions in the current code. In Phase 0, 97–100% of functions in click, cobra and two TypeScript projects mapped correctly, checked against each language's own parser ([docs/phase0.md](docs/phase0.md)).
3. **Label:** hot, error-prone and unobserved, with guidance; release drift from git.

## Compared with alternatives

| Tool | What it does | Difference |
|---|---|---|
| [Sentry MCP](https://docsearch.algolia.com/mcp/docs/repo/getsentry/sentry-mcp) | Query Sentry issues and events | Issue-centric and not tied to the function being edited; no traffic data |
| [otlp-mcp](https://cdn.jsdelivr.net/gh/tobert/otlp-mcp@main/README.md) | Local OTLP telemetry for agents | For local development, not production facts |
| [OpenTelemetry MCP servers](https://glama.ai/mcp/servers/integrations/opentelemetry) | Raw trace and metric queries | No per-function facts, labels or guidance |

prodtruth is not an observability backend. It reads the one you already have.

## Contributing

Language patterns, backend adapters and path-mapping cases are the most useful contributions. See [CONTRIBUTING.md](CONTRIBUTING.md). [Decisions](docs/decisions.md) · [Phase 0](docs/phase0.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md). MIT licensed.
