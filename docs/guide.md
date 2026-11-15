# prodtruth guide

## 1. Install and requirements

- **Node.js 22.18 or newer** and **git**
- Telemetry from at least one of: a span-statistics export (any tracing backend), Sentry, Tempo, Datadog or Honeycomb
- An MCP-capable coding agent (Claude Code, Codex, Cursor, …) to use it from

```bash
npx prodtruth init        # once published to npm
# until then:
git clone https://github.com/git-ishaan/prodtruth.git && cd prodtruth && npm install && npm link
```

## 2. Quick start

In your service's repository:

```bash
prodtruth init                       # writes prodtruth.json
# export span statistics to telemetry/spans.csv (format below)
prodtruth check                      # how much of the telemetry maps to code
prodtruth hot                        # the hottest functions
claude mcp add prodtruth -- npx -y prodtruth serve
```

This repository has a demo service in `demo/` with made-up telemetry, so `prodtruth hot` works right after cloning:

```
demo/src/billing/charge.ts#chargeCard  (lines 3–7)  🔥 hot ⚠️ error-prone
  28,770 calls/min (580,000,000 total) · 0.21% errors (1,218,000) · p95 180 ms
  2026-11-01 to 2026-11-15 (14 days) · span-import · release v1.0.0 (…)
  Hot path (about 28,770 calls/min). Keep behavior identical, add or run tests before refactoring, and measure before "optimizing". …
```

## 3. Commands

| Command | Example | What it does |
|---|---|---|
| `init` | `prodtruth init --import telemetry/spans.csv --sentry acme/api` | writes `prodtruth.json`, prints the MCP setup |
| `serve` | `prodtruth serve` | the MCP server on stdio (your agent starts it) |
| `facts` | `prodtruth facts src/billing/charge.ts#chargeCard`, `prodtruth facts src/billing/charge.ts --json` | facts for one function, or every function in a file |
| `hot` | `prodtruth hot --limit 3 --json` | the hottest functions |
| `errors` | `prodtruth errors` | the most error-prone functions |
| `unobserved` | `prodtruth unobserved --json --refresh` | functions in traced files with no calls in the window, with the caveat |
| `impact` | `prodtruth impact main`, `prodtruth impact main --json --quiet` | functions a branch changes or removes, with their facts; exits 1 if hot or error-prone code is touched |
| `comment` | `prodtruth comment main`, `prodtruth comment main --always --plain` | the pull request comment (Markdown); prints nothing when nothing hot or error-prone is touched, unless `--always` |
| `check` | `prodtruth check`, `prodtruth check --json` | sources, malformed rows, and the share of top functions mapped; exits 1 on malformed rows or under 90% |

Flags: `--refresh` (skip the cache), `--json`, `--quiet`, `--plain`, `--no-color` (also `NO_COLOR`), `--limit`, `-h`, `-v`. Exit codes: `0` done, `1` findings (above), `2` usage or runtime error.

## 4. MCP tools

| Tool | Input | Returns |
|---|---|---|
| `get_runtime_facts` | `symbol` (`path#function` or `path#Class.method`), or `file` (+ `function`) | facts per function |
| `list_hot_paths` | `limit`, `pathPrefix` | hot functions, busiest first |
| `list_unobserved` | `limit`, `pathPrefix` | candidates, each with the caveat |
| `pr_impact` | `base` (default origin/main, then main), `head` | functions changed or removed, with facts, plus lists of hot, error-prone and unobserved ones |

Every tool accepts `refresh`, has input and output JSON schemas, is marked read-only, and includes `meta` (window, HEAD, sources and cache age). Errors come back as a structured result, not an exception: `{"error": {"code": "not_found" | "bad_request" | "source_error" | "git_error", "message": "…"}}` with `isError: true`.

**What agents are told** (the server's instructions): check facts before deleting, refactoring or changing error handling; keep hot paths' behavior identical and test first; read top issues before touching error-prone code; never delete unobserved code on that basis alone, and ask the user first; mention release drift.

A fact looks like this:

```json
{
  "symbol": "src/billing/charge.ts#chargeCard",
  "file": "src/billing/charge.ts",
  "name": "chargeCard",
  "lines": [3, 7],
  "dataWindow": "2026-11-01 to 2026-11-15 (14 days)",
  "sources": ["span-import"],
  "release": { "release": "v1.0.0", "headDriftCommits": 2, "fileChanged": true, "note": "2 commits since this release; this file changed since then, so the facts may describe older code" },
  "calls": { "total": 580000000, "perMinute": 28769.8, "source": ["span-import"] },
  "errors": { "total": 1218000, "perDay": 87000, "rate": 0.0021, "topIssues": [], "source": ["span-import"] },
  "latency": { "p50ms": 42, "p95ms": 180 },
  "labels": ["hot", "error-prone"],
  "guidance": "Hot path (about 28,770 calls/min). Keep behavior identical, …"
}
```

## 5. Import format

A JSON array (or `{"rows": [...]}`) or a CSV file with a header. One row per function, per service or release if you like (rows for the same function are added up).

| Column | Required | Meaning |
|---|---|---|
| `file` | yes | the source path as your telemetry reports it (deployed paths are fine) |
| `function` | yes | the function name, qualified or not (`chargeCard`, `Invoices.render`, `pkg.(*T).M`) |
| `calls` | one of these | calls in the window |
| `errors` | one of these | failed calls in the window (not more than `calls`) |
| `p50ms`, `p95ms` | no | latency |
| `windowStart`, `windowEnd` | yes | ISO dates (`2026-11-01` or `2026-11-01T00:00:00Z`) |
| `release` | no | the deployed commit or tag, for drift |
| `service` | no | for your own bookkeeping |
| `line` | no | a line inside the function, to tell same-named functions apart |

A bad row is skipped and reported with its row number by `prodtruth check`. Nothing is dropped silently. Most tracing backends can export this with a query grouped by `code.file.path` and `code.function.name` (the current OpenTelemetry attributes).

## 6. prodtruth.json

```json
{
  "import": ["telemetry/spans.csv"],
  "sentry": { "org": "acme", "project": "api", "tokenEnv": "SENTRY_AUTH_TOKEN" },
  "tempo": { "url": "https://tempo.internal", "tokenEnv": "TEMPO_TOKEN" },
  "datadog": { "site": "datadoghq.eu", "tokenEnv": "DD_ACCESS_TOKEN", "service": "billing" },
  "honeycomb": { "dataset": "prod", "keyEnv": "HONEYCOMB_KEY" },
  "windowDays": 14,
  "pathMap": [{ "from": "/app/", "to": "" }],
  "sourceMaps": [{ "file": "static/js/main.js", "map": "build/static/js/main.js.map" }],
  "thresholds": { "hotTopShare": 0.05, "hotPerMinute": 1000, "errorRate": 0.01, "errorsPerDay": 100 },
  "cacheTtlSeconds": 3600
}
```

- **Tokens are environment variable names**, never values. A value that looks like a token is refused. Use read-only scopes: Sentry `project:read` and `event:read`; Datadog `apm_read` (an access token, or `apiKeyEnv` with `appKeyEnv`); a Honeycomb key with query access.
- **Backends** group by `code.function.name` and `code.file.path`. Older instrumentation sends `code.function` and `code.filepath`; set `"attrs": {"function": "code.function", "file": "code.filepath"}` on that backend. Honeycomb queries cover at most 7 days.
- **pathMap** rewrites deployed path prefixes. Without it, prodtruth matches the longest path suffix that's unique in the repository (`/app/src/a.ts` → `src/a.ts`), and reports when a suffix is ambiguous.
- **sourceMaps** map bundled JavaScript frames (line and column) back to the original source.
- **Labels:** hot = top 5% by calls or over 1,000 calls/min; error-prone = over 1% errors or over 100 errors a day; unobserved = no calls in the window in a file where tracing saw other functions run.

Backend results are cached for `cacheTtlSeconds` in `~/.cache/prodtruth/` (set `PRODTRUTH_CACHE_DIR` to move it). Use `--refresh` or the tools' `refresh` to bypass. Only aggregates are cached: titles, links, counts, file, function, line and release. Event payloads never are.

## 7. CI: the pull request comment

```yaml
name: PR impact
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  impact:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: git-ishaan/prodtruth@main
        env:
          SENTRY_AUTH_TOKEN: ${{ secrets.SENTRY_AUTH_TOKEN }}   # if you use Sentry
```

The Action posts one comment per PR (updated in place) when the PR touches hot or error-prone functions, or deletes unobserved ones. Inputs: `base`, `always`, `github-token`. Outputs: `hot`, `error-prone`.

## 8. Troubleshooting

| Message | Fix |
|---|---|
| `No prodtruth.json in … Run prodtruth init.` | Run `prodtruth init` in the repository root |
| `No telemetry could be loaded: telemetry/spans.csv: … not found` | Export the span statistics there, or fix `import` |
| `… 3 malformed rows skipped (see prodtruth check)` | `prodtruth check` lists each row and what's wrong |
| `file not in the repository` (in `check`) | The path doesn't match a tracked file: add a `pathMap` rule, or commit the file |
| `ambiguous: 2 files end with index.ts (add a pathMap rule)` | Add a `pathMap` rule for that deploy prefix |
| `function X not found in … (renamed or moved since that release?)` | The code changed since the telemetry's release, or the name format is unusual; a `line` column helps |
| `Sentry: set SENTRY_AUTH_TOKEN to an auth token with read-only scopes …` | Export the token in the environment the agent or CI runs in |
| `Sentry rejected the token … (401)` / `can't read … (403)` | Check the token and its scopes |
| `release v1.0.0 isn't a commit or tag in this repository, so drift is unknown` | Report the deployed commit SHA as `release`, or `git fetch --tags` |

## 9. FAQ

**Does prodtruth send my code anywhere?** No. It reads telemetry with read-only queries and maps it locally.

**Does "unobserved" mean I can delete it?** No. It means no calls were seen in the window. Scheduled jobs, rare paths, feature flags and unsampled services all look like that. Agents are told to ask first.

**Is calls/min a peak?** No, it's the average over the window. The window is always shown.
