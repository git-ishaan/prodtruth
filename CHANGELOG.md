# Changelog

All notable changes are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org/).

## [Unreleased]

### Added

- Span-statistics import (CSV or JSON) with a documented, validated schema; malformed rows are reported with row numbers.
- Sentry adapter: issues from the last 14 days, attributed to the innermost in-app frame; only titles, links, counts and code locations are kept.
- Tempo, Datadog and Honeycomb adapters querying by the OpenTelemetry `code.*` attributes.
- Mapping to current code: path rules, longest unique suffix, source maps, and runtime name formats for TypeScript/JavaScript, Python, Go, Rust and Java; release drift from git.
- Facts per function with labels (hot, error-prone, unobserved) and guidance; unobserved always carries its caveat and needs instrumented files.
- MCP server (`prodtruth serve`): `get_runtime_facts`, `list_hot_paths`, `list_unobserved`, `pr_impact`, with JSON schemas, structured errors and agent instructions.
- CLI: `init`, `facts`, `hot`, `errors`, `unobserved`, `impact`, `comment`, `check`; a one-hour cache with `--refresh`.
- A GitHub Action that comments on pull requests touching hot or error-prone functions, updating one comment in place.
