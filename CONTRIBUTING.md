# Contributing to prodtruth

Thanks for helping. Small, focused pull requests are easiest to review. Language patterns, path-mapping cases and backend adapters are the most useful contributions.

## Setup

Requires Node.js 22.18 or newer and git.

```bash
git clone https://github.com/git-ishaan/prodtruth.git
cd prodtruth
npm install                 # installs and builds
npm test                    # builds, then runs the suite (fixture service, fake Sentry, MCP client; no network)
node scripts/examples.mjs   # runs every documented command against the fixture service
prodtruth hot               # try it on the demo service in demo/
```

## Project layout

```
src/observations.ts  import format, CSV parser, validation
src/sentry.ts        Sentry adapter
src/backends.ts      Tempo, Datadog, Honeycomb adapters
src/symbols.ts       pattern-based symbol index per language
src/map.ts           paths, function names, source maps → symbols
src/facts.ts         aggregation, labels, guidance
src/engine.ts        loading, queries, PR impact
src/mcp.ts           MCP server, tool schemas, instructions
src/comment.ts       the PR comment
src/cli.ts           commands and flags
scripts/phase0.mjs   mapping accuracy against independent parsers (scripts/truth/)
```

## Guidelines

- A mapping fix comes with a regression test, ideally from real code, and a rerun of `scripts/phase0.mjs`.
- Never cache or return event payloads; only aggregates and code locations.
- New dependencies need a reason in `docs/decisions.md`.
- Commit messages are one line.
