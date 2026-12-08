# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org/).

## [0.1.0] - 2026-12-08

### Added

- `prodtruth demo`: builds a small payments service with made-up telemetry and shows, from real facts, which "uncalled" functions production still uses.
- Claude Code hook (`prodtruth hook`, `prodtruth hook --install`): a file's production facts go into the agent's context after it reads the file and before it edits it, once per session.
- `prodtruth map`: a self-contained HTML treemap of the code, colored by production traffic, with a table view.
- `prodtruth prune`: deletion candidates as a Markdown checklist, ranked by confidence (references, window, traffic in the file).
- `prodtruth annotate` and Action line notes: hot paths, error-prone functions and deletions of live code marked on the PR diff.
- OpenTelemetry Collector file-exporter output as an import (calls, errors, p50/p95 from spans with code attributes).
- Scheduled entry points: crontab, Kubernetes CronJob, GitHub Actions schedules, Celery beat, Vercel crons and serverless schedules mark functions as `scheduled` instead of unobserved.
- Feature flags: a production flag export (`flags` in prodtruth.json) marks code behind off flags as `flag-off`.
- Sentry issue titles are scrubbed of personal data and secrets before they're cached or shown.

- Span-statistics import (CSV or JSON) with a documented, validated schema; malformed rows are reported with row numbers.
- Sentry adapter: issues from the last 14 days, attributed to the innermost in-app frame; only titles, links, counts and code locations are kept.
- Tempo, Datadog and Honeycomb adapters querying by the OpenTelemetry `code.*` attributes.
- Mapping to current code: path rules, longest unique suffix, source maps, and runtime name formats for TypeScript/JavaScript, Python, Go, Rust and Java; release drift from git.
- Facts per function with labels (hot, error-prone, unobserved) and guidance; unobserved always carries its caveat and needs instrumented files.
- MCP server (`prodtruth serve`): `get_runtime_facts`, `list_hot_paths`, `list_unobserved`, `pr_impact`, with JSON schemas, structured errors and agent instructions.
- CLI: `init`, `facts`, `hot`, `errors`, `unobserved`, `impact`, `comment`, `check`; a one-hour cache with `--refresh`.
- A GitHub Action that comments on pull requests touching hot or error-prone functions, updating one comment in place.
