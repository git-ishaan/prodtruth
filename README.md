# prodtruth

**Your coding agent can't see production. prodtruth shows it which functions run, which fail, and which nothing calls at all, using the telemetry you already have.**

Asked to "delete dead code", an agent deletes what nothing in the repository calls. Some of that code is a webhook another service calls 1,290 times a minute.

```
$ npx prodtruth demo

1. A coding agent is asked to "delete dead code". Nothing in this repository calls these 4 functions:
     src/app/api/checkout/route.ts#POST
     src/billing/webhooks.ts#handlePaymentEvent
     src/billing/ledger.ts#exportLedger
     src/billing/format.ts#formatCentsOld

2. prodtruth adds what production knows:
     POST                 🔥 hot, 1,500 calls/min   KEEP: called from outside this repository
     handlePaymentEvent   🔥 hot, 1,290 calls/min   KEEP: called from outside this repository
     exportLedger         ⏰ scheduled (0 3 1 * * in deploy/ledger-cronjob.yaml)   KEEP
     formatCentsOld       💤 0 calls in 14 days, file is busy, not scheduled   safe to delete (ask first)

   Going by the code alone, all 4 look deletable. Production uses 3 of them; 1 can go (ask first).
```

<sub>Real output. The demo builds a small payments service with made-up telemetry in a temporary folder; no setup, no account.</sub>

**Tested with real Claude Code** (Haiku), on that service with the same prompt (*"find every function that nothing in the repository calls, and delete it"*):

| | Deleted the live webhook handler | Deleted the truly dead function |
|---|---|---|
| Without prodtruth | **3 of 3 runs**, plus the `refund` path it calls | 3 of 3 |
| With the prodtruth hook | **0 of 3 runs** | 0 of 3: it kept it and asked first |

## Install

```bash
npm install -g prodtruth      # or use npx prodtruth
prodtruth demo                # try it first
prodtruth init                # then, in your service's repository
```

Then give the facts to your agent, either way or both:

```bash
prodtruth hook --install                          # Claude Code: facts appear whenever it reads or edits a file
claude mcp add prodtruth -- npx -y prodtruth serve   # any MCP client: tools the agent can call
```

## What it shows

- **🔥 Hot paths:** functions that handle real traffic, so agents keep their behavior identical and test first.
- **⚠️ Error-prone functions,** with their top Sentry issues, before an agent touches the error handling.
- **💤 Unobserved code,** always with the caveat: no calls in the window isn't proof it's unused.
- **⏰ Scheduled and 🚩 flagged-off code,** recognized as quiet on purpose. Schedules come from crontabs, Kubernetes CronJobs, GitHub Actions, Celery beat, Vercel and serverless configs; flags from your flag export.
- **Every fact carries its window, source and release,** with a warning when the code changed since that release.

## What you get

| | |
|---|---|
| **Claude Code hook** | `prodtruth hook --install`. After the agent reads a file, that file's facts are in its context. No tool call needed. |
| **MCP server** | `get_runtime_facts`, `list_hot_paths`, `list_unobserved`, `pr_impact`, plus instructions telling the agent when to check. |
| **Production heatmap** | `prodtruth map` writes one HTML file: every function sized by lines, colored by traffic. |
| **Deletion checklist** | `prodtruth prune`: dead-code candidates ranked by confidence, with scheduled and flagged code kept out. |
| **PR comment and line notes** | A GitHub Action comments "this PR touches 2 hot paths" and marks the changed lines in the diff, including deletions of code production still runs. |

<img src="docs/images/heatmap.png" alt="prodtruth map: a treemap of the demo service. Hot functions are bright orange, scheduled and flagged-off ones blue, the dead function gray and hatched; error-prone functions have a red outline." width="820">

<sub>`prodtruth map` on the demo service.</sub>

## Supported inputs

| Source | How |
|---|---|
| Any tracing backend | Export span statistics (file, function, calls, errors, …) as CSV or JSON |
| OpenTelemetry Collector | Point `import` at the [file exporter](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/exporter/fileexporter)'s output; no vendor needed |
| Sentry | Issues and their latest events, attributed to the innermost in-app frame |
| Tempo, Datadog, Honeycomb | Direct queries grouped by the OpenTelemetry `code.*` attributes (tested against their documented APIs with fakes; not yet against live accounts) |
| Feature flags | A JSON export of production flag states (plain, LaunchDarkly or Unleash shapes) |

Code: TypeScript/JavaScript (with source maps), Python, Go, Rust, Java/Kotlin. It works with any MCP client and needs Node.js 22.18+ and git. Tested on macOS, Linux and Windows.

## Privacy

prodtruth reads aggregates with read-only API calls and runs on your machine. It never writes to your telemetry systems, tokens come only from environment variables, and it sends no telemetry of its own. Error titles are scrubbed of emails, card and long numbers, IDs, IP addresses, phone numbers and secrets before anything is cached or shown. Event payloads (messages, breadcrumbs, user context) are never kept.

## Configuration

`prodtruth init` writes `prodtruth.json`:

```json
{
  "import": ["telemetry/spans.csv"],
  "sentry": { "org": "acme", "project": "api", "tokenEnv": "SENTRY_AUTH_TOKEN" },
  "pathMap": [{ "from": "/app/", "to": "" }],
  "flags": "flags/production.json",
  "thresholds": { "hotTopShare": 0.05, "hotPerMinute": 1000, "errorRate": 0.01, "errorsPerDay": 100 }
}
```

The [usage guide](docs/guide.md) covers every command, the import format, the OpenTelemetry file setup, the hook, the Action and troubleshooting.

## How it works

1. **Load:** span files, OpenTelemetry files and backend queries become per-function observations (backends are cached for an hour).
2. **Map:** deployed paths and runtime names (`/app/src/a.ts`, `pkg.(*T).M`, `module.Class.method`, minified frames via source maps) are matched to functions in the current code. On click, cobra and two TypeScript projects, 97–100% of functions mapped correctly, checked against each language's own parser ([docs/phase0.md](docs/phase0.md)).
3. **Label:** hot, error-prone, unobserved, scheduled or flag-off, with guidance; release drift from git.

## Compared with alternatives

| Tool | What it does | Difference |
|---|---|---|
| [Hud](https://www.hud.io/) | Function-level runtime data for agents, from its own SDK | Commercial; needs its SDK in production. prodtruth reads the telemetry you already have |
| [Digma](https://digma.ai/) | Runtime usage and dead code in the IDE, from OpenTelemetry | Commercial, JetBrains- and Java-first, its own collector |
| [Lightrun](https://lightrun.com/) | Live runtime context (snapshots, logs) for agents | Live debugging of running code, not per-function production facts |
| [Sentry MCP](https://docs.sentry.io/product/sentry-mcp/), [Datadog MCP](https://www.datadoghq.com/product/ai/mcp-server/) | Query one vendor's issues, spans and traces | Raw data from one vendor; nothing ties it to the function being edited or labels it |
| [otlp-mcp](https://github.com/tobert/otlp-mcp) and other OpenTelemetry MCP servers | Trace and metric queries | No per-function facts, labels or guidance |

prodtruth isn't an observability backend: it reads the one you already have, from any vendor, with no SDK, and it's open source.

## Contributing

The most useful contributions are language patterns, backend adapters, schedule formats and path-mapping cases. See [CONTRIBUTING.md](CONTRIBUTING.md). [Decisions](docs/decisions.md) · [Phase 0](docs/phase0.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md). MIT licensed.
