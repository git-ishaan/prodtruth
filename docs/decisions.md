# Decisions

One line each: decision — reason — date.

- Require Node 22.18+, not 20 — node:sqlite (the cache) needs 22.13+; Node 20 is end-of-life; same as the other projects — 2026-11-14
- @modelcontextprotocol/sdk 1.32.2 and zod 4.6.7 — the official MCP server SDK (stdio transport, tool schemas, instructions); zod is how it takes JSON schemas. Same versions as gitwhy — 2026-11-14
- Pattern-based symbol index, not tree-sitter — tree-sitter needs native builds or ~1 MB of wasm per language; prodtruth only needs "which function contains line N" and names. Measured in Phase 0 against each language's own parser: 99–100% of frames map — 2026-11-14
- Languages: TypeScript/JavaScript, Python, Go, Rust, Java/Kotlin — the common Sentry and OpenTelemetry stacks; more can be added as patterns — 2026-11-14
- No telemetry backend SDKs: plain fetch to documented read-only endpoints — fewer dependencies; every request is a query — 2026-11-14
- Read both the current OTel code attributes (code.function.name, code.file.path) and, by config, older ones (code.function, code.filepath) — verified against the semantic conventions registry: the old names are deprecated but still emitted by older instrumentation — 2026-11-14
- Sentry errors are attributed to the innermost in-app frame of the last exception, and the window count comes from the 14-day stats buckets — that's where the error happened; an issue's `count` covers its whole lifetime — 2026-11-14
- Sentry events never contribute calls, only errors — error events say nothing about how often a function runs — 2026-11-14
- When spans report errors, the error rate uses span errors (same denominator as calls); Sentry issues still appear as top issues — mixing Sentry event counts with span call counts would give a meaningless rate — 2026-11-14
- Only titles, links, counts, file, function, line and release are kept from Sentry; never messages, breadcrumbs or context — the PRD: never cache raw event payloads (a test checks a card number in a message never reaches the cache) — 2026-11-14
- "Unobserved" only for functions in files where tracing saw some calls; other files are "no data" — the PRD requires the symbol to be reachable by instrumentation; a file nobody traced says nothing about its functions — 2026-11-14
- Calls per minute is the average over the window, not a p50 — import rows and backend counts are totals; the field name says "perMinute", the window is always shown — 2026-11-14
- Duplicate definitions (Python @overload stubs, redefinitions) map to the last one — it's the one that runs; found on click in Phase 0 — 2026-11-14
- A bare function name prefers the top-level function in Go and JavaScript, not in Python — Go and V8 print the type for methods ("(*T).M", "Class.m"); Python frames print only the function name — 2026-11-14
- Deleted functions in pr_impact get facts from the telemetry that no longer maps to HEAD — "a PR deletes code production still runs" is the most important case the PRD names — 2026-11-14
- Cache in ~/.cache/prodtruth/<repo hash>.db (PRODTRUTH_CACHE_DIR overrides), backends only, keyed by settings and day — keeps the repository clean; import files are read directly since they're local — 2026-11-14
- The MCP server also memoizes facts in memory until HEAD, an import file or the TTL changes — tool calls stay fast without re-reading files — 2026-11-14
- `impact` exits 1 when hot or error-prone code is touched; `check` exits 1 on malformed rows or under 90% of top functions mapped — S3: 1 means findings — 2026-11-14
- PR comment: one per PR, found by a hidden marker and updated in place; nothing is posted when nothing hot or error-prone is touched — no noise on every PR — 2026-11-14
- The repository carries a demo service with made-up telemetry (demo/, prodtruth.json) — lets anyone try prodtruth here, and lets the PR-comment Action be tested on this repository's own PRs — 2026-11-14
- Tempo, Datadog and Honeycomb adapters follow their API docs and are tested against fakes only — no accounts were available; Datadog's request and response shapes were checked in its API reference, Tempo's endpoint and parameters likewise (its response body isn't documented on that page), Honeycomb's result shape partly — 2026-11-14
- The hook uses PostToolUse on Read and PreToolUse on Edit|Write with additionalContext, once per session per file (deduplicated in the existing SQLite cache) — Claude Code shows plain hook stdout to the agent only for a few events; additionalContext is the documented way to add context on tool events. Context on PreToolUse arrives with the tool result, so it can't stop an edit already made; real runs showed the agent reverting instead — 2026-12-08
- The hook never fails a tool call: any problem prints nothing and exits 0 (errors to stderr) — a broken telemetry file must not block the agent's work — 2026-12-08
- Scheduled and flag-off are labels that replace unobserved, not extra notes — prune, list_unobserved and the PR comment then leave them out without special cases — 2026-12-08
- Schedules are found by one git grep plus crontab file names, and commands are resolved by tokens that name repository files or modules — no YAML or cron parser dependency; a command naming only a file marks all its functions, which can only make fewer things look dead — 2026-12-08
- Flagged-off code = functions called on the flag's line or in the block under it, and the containing function only for a negated early-exit guard — the function that checks a flag still runs; marking it would hide real dead code — 2026-12-08
- Prune confidence: low when the name appears outside its definition (not counting tests), high with a 14-day window and 1,000+ calls to the rest of the file — a name in a registry or config means dynamic use; traffic in the same file shows tracing covers it — 2026-12-08
- OTLP import keeps every span duration for exact p50/p95 — simple and exact; a sketch would be needed only for files with millions of spans — 2026-12-08
- The heatmap is server-rendered SVG with native tooltips and no scripts, in one file — shareable as is, opens offline, nothing to load; palette checked with the dataviz validator (OKLab ΔE ≥ 18 under color-blindness simulation), error-prone also marked with an outline and ⚠ — 2026-12-08
- Scrubbing is regex-based on titles only (emails, numbers, IDs, IPs, phones, known secret formats, key=value secrets) — titles are the only free text kept; payloads were already never read — 2026-12-08
- `npx prodtruth demo` is embedded in the package as source strings, not files — the package ships only dist/src; the demo stays in sync with the code that renders it — 2026-12-08
- npm install is `npm i -g prodtruth`; site/ removed — README and npm page instead of a landing page, as for the other projects — 2026-12-08
