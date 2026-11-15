# Phase 0: mapping production frames to code

Done on 2026-11-14.

**Exit criterion:** ≥ 90% of top functions mapped. **Result: met** (97–100% on every repository and format below).

## What I could and couldn't test

The PRD asks to map one service's Sentry frames and exported spans. No Sentry account or production service was available. Instead:

- **Real code, independent ground truth.** Four real repositories: [pallets/click](https://github.com/pallets/click) (Python, 1,313 functions), [spf13/cobra](https://github.com/spf13/cobra) (Go, 595), and two TypeScript projects from this family, promptdiff (62) and ctxbloat (70). Each function's name, class and line range came from the language's **own parser** (Python `ast`, Go `go/parser`, `@babel/parser`), not from prodtruth's index.
- **Frames in the formats runtimes really report**, generated from that ground truth (`scripts/phase0.mjs`):
  - Sentry Python: deployed absolute path (`/app/src/click/core.py`), bare `co_name` (`invoke`), a line inside the body.
  - Span rows for Python: qualified names (`click.core.Command.invoke`), no line.
  - Sentry Go: `(*Command).Execute` with a line. Span rows for Go: `github.com/spf13/cobra.(*Command).Execute`.
  - V8: `Class.method` with a line. Span rows for TypeScript: a bare name and a `webpack:///./src/…` path.
- Every function counts, not just a sample. A mapping counts only if it lands on exactly the right function (file and first line).

Real Sentry data will have messier paths (vendored code, minified bundles, unusual deploy layouts). `pathMap`, source maps and `prodtruth check` exist for those, but they weren't exercised on a real service.

## Results

| Repository | Format | Mapped correctly |
|---|---|---|
| click (Python) | Sentry frame (path, `co_name`, line) | 1313/1313 (100%) |
| click (Python) | Span row (`module.Class.func`, no line) | 1309/1313 (100%) |
| cobra (Go) | Sentry frame (`(*T).M`, line) | 595/595 (100%) |
| cobra (Go) | Span row (`pkg/path.(*T).M`, no line) | 595/595 (100%) |
| promptdiff (TS) | V8 frame (`Class.method`, line) | 62/62 (100%) |
| promptdiff (TS) | Span row (name only, no line) | 60/62 (97%) |
| ctxbloat (TS) | V8 frame | 70/70 (100%) |
| ctxbloat (TS) | Span row | 70/70 (100%) |

The remaining misses are genuine ambiguity, reported as such rather than guessed. Two classes in one file both have `push()`, and a span row with only the name `push` can't say which. Python files define both a top-level function and a method with the same name, and span rows qualify neither.

## What the first runs found (all fixed, with regression tests)

The first measurement was 92–98%. Looking at every miss found six bugs in the pattern index and the mapper:

1. **Python signatures over several lines** closing at the def's indentation (`    ) -> None:`) ended the function early.
2. **String contents were dropped with their indentation**, so a docstring's closing `"""` line looked unindented and ended the class.
3. **`@overload` stubs** (one-line defs) swallowed the real definition after them; now the last definition, the one that runs, wins.
4. **A quote inside a regex literal** (`/"/g`) opened a fake string that ran for many lines and hid every later function (ctxbloat's `report.ts`).
5. **Object-literal return types** (`): { a: boolean } {`) made a method look one line long.
6. **Class names starting with `_`** (`_NonClosingTextIOWrapper`) weren't recognized as classes in qualified names, and in Go a package function and a method with the same name were ambiguous (Go names methods `(*T).M`, so a bare name is the function).

## OpenTelemetry attribute names

Checked against the semantic conventions registry on 2026-11-14: `code.function.name` (fully qualified, e.g. `com.example.MyHttpService.serveRequest`), `code.file.path` and `code.line.number` are stable. `code.function`, `code.namespace`, `code.filepath` and `code.lineno` are deprecated. The backend adapters group by the stable names by default; `attrs` in prodtruth.json switches to the old ones.

## Reproduce

The ground-truth extractors are in `scripts/truth/` (Python `ast`, Go `go/parser`, `@babel/parser`):

```bash
python3 scripts/truth/python.py <click checkout> > click.jsonl
go run scripts/truth/go.go <cobra checkout> > cobra.jsonl
node scripts/truth/typescript.mjs <repo> > repo.jsonl        # needs @babel/parser installed
npm run build && node scripts/phase0.mjs py <click checkout> click.jsonl 100000
```

Checkouts used: click and cobra at their default branches as of 2026-11-14 (shallow clones), promptdiff and ctxbloat at their latest commits.
