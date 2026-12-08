import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Cache, cachePath } from "./cache.js";
import { renderAnnotations, renderComment } from "./comment.js";
import { createDemo, DEMO_NOW } from "./demo.js";
import { renderHeatmap } from "./heatmap.js";
import { handleHook, installHook } from "./hook.js";
import { mentions, prune, renderPrune } from "./prune.js";
import { langOf } from "./symbols.js";
import { CONFIG_FILE, ConfigError, INIT_CONFIG, loadConfig, type Config } from "./config.js";
import { errorProne, factsFor, hotPaths, load, prImpact, QueryError, unobserved, type Loaded } from "./engine.js";
import type { Facts } from "./facts.js";
import { GitError, head, repoRoot } from "./git.js";
import { defaultBase } from "./mcp.js";
import { SourceError } from "./observations.js";

export const VERSION: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

const HELP = `prodtruth: production facts about each function, for coding agents

Usage
  prodtruth init                 write prodtruth.json and print the MCP setup
  prodtruth serve                run the MCP server (stdio) for your agent
  prodtruth facts <file[#fn]>    facts for a function, or every function in a file
  prodtruth hot                  the hottest functions
  prodtruth errors               the most error-prone functions
  prodtruth unobserved           functions in traced files with no calls in the window
  prodtruth impact [base]        functions a branch changes or removes, with their facts
  prodtruth comment [base]       the pull request comment for that impact (Markdown)
  prodtruth check                sources, malformed rows, and how much telemetry maps to code
  prodtruth prune                functions that look safe to delete, ranked by confidence (Markdown checklist)
  prodtruth map                  write a production heatmap of the code (HTML)
  prodtruth annotate [base]      GitHub Actions annotations on the changed lines a PR touches
  prodtruth hook                 Claude Code hook: facts for the file the agent reads or edits (JSON on stdin)
  prodtruth hook --install       add that hook to .claude/settings.json
  prodtruth demo [dir]           try it on a demo service with made-up telemetry (no setup)

Options
  --import <file>                with init: the span-stats file (default telemetry/spans.csv)
  --sentry <org/project>         with init: add Sentry
  --limit <n>                    how many to list
  --always                       with comment: print a comment even when nothing hot is touched
  --out <file>                   with map: where to write (default prodtruth-map.html)
  --refresh                      ignore the cache and query backends again
  --json                         machine-readable output
  --quiet, --plain, --no-color   output modes (also NO_COLOR)
  -h, --help / -v, --version

Exit codes: 0 done, 1 impact touches hot or error-prone code / check found problems, 2 usage or runtime error.`;

export interface CliIo {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  isTTY: boolean;
  /** For serve: starts the MCP server on stdio (tests replace it). */
  serve?: (deps: { load: (refresh: boolean) => Promise<Loaded>; version: string }) => Promise<void>;
  /** For hook: all of stdin. */
  stdin?: () => Promise<string>;
  now?: () => Date;
}

class UsageError extends Error {}

const num = (x: number) => Math.round(x).toLocaleString("en-US");

export function describe(f: Facts, plain: boolean): string {
  const dot = plain ? ", " : " · ";
  const mark = (l: string) => (plain ? `[${l}]` : l === "hot" ? "🔥 hot" : l === "error-prone" ? "⚠️ error-prone" : l === "scheduled" ? "⏰ scheduled" : l === "flag-off" ? "🚩 flag off" : "💤 unobserved");
  const lines = [`${f.symbol}  (lines ${f.lines[0]}–${f.lines[1]})${f.labels.length ? `  ${f.labels.map(mark).join(" ")}` : ""}`];
  const stats = [f.calls ? `${num(f.calls.perMinute)} calls/min (${num(f.calls.total)} total)` : "", f.errors ? `${f.errors.rate !== undefined ? `${(f.errors.rate * 100).toFixed(2)}% errors` : `${num(f.errors.perDay)} errors/day`} (${num(f.errors.total)})` : "", f.latency?.p95ms !== undefined ? `p95 ${f.latency.p95ms} ms` : ""].filter(Boolean);
  if (stats.length) lines.push(`  ${stats.join(dot)}`);
  lines.push(`  ${f.dataWindow}${f.sources.length ? `${dot}${f.sources.join(", ")}` : ""}${f.release ? `${dot}release ${f.release.release}${f.release.note ? ` (${f.release.note})` : ""}` : ""}`);
  for (const i of f.errors?.topIssues.slice(0, 3) ?? []) lines.push(`  issue: ${i.title} (${num(i.count)})${i.url ? ` ${i.url}` : ""}`);
  lines.push(`  ${f.guidance}`);
  return lines.join("\n");
}

/** Loads facts, reusing them in memory until HEAD, an import file or the TTL changes (for the MCP server). */
export function loader(root: string, cfg: Config, env: NodeJS.ProcessEnv, now: () => Date) {
  const cache = new Cache(cachePath(root, env), () => now().getTime());
  let memo: { key: string; at: number; value: Loaded } | undefined;
  const stamp = () => [head(root), ...cfg.import.map((f) => (existsSync(join(root, f)) ? `${f}:${statSync(join(root, f)).mtimeMs}` : `${f}:missing`))].join("|");
  return {
    cache,
    load: async (refresh: boolean): Promise<Loaded> => {
      const key = stamp();
      if (!refresh && memo && memo.key === key && now().getTime() - memo.at < cfg.cacheTtlSeconds * 1000) return memo.value;
      const value = await load(root, cfg, env, { refresh, now: now(), cache });
      memo = { key, at: now().getTime(), value };
      return value;
    },
  };
}

export async function main(argv: string[], io: CliIo): Promise<number> {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        import: { type: "string" },
        sentry: { type: "string" },
        limit: { type: "string" },
        always: { type: "boolean", default: false },
        out: { type: "string" },
        install: { type: "boolean", default: false },
        refresh: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        quiet: { type: "boolean", default: false },
        plain: { type: "boolean", default: false },
        "no-color": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (err) {
    io.stderr(`${(err as Error).message}\nRun prodtruth --help for usage.`);
    return 2;
  }
  const v = args.values;
  if (v.version) return io.stdout(VERSION), 0;
  if (v.help || !args.positionals.length) return io.stdout(HELP), v.help ? 0 : 2;
  const [command, ...rest] = args.positionals;
  const plain = v.plain || v["no-color"] || Boolean(io.env.NO_COLOR) || !io.isTTY;
  const now = io.now ?? (() => new Date());
  try {
    if (command === "demo") return await runDemo(rest[0], io, plain);
    if (command === "hook" && !v.install) {
      // A hook must never get in the agent's way: any problem means no output.
      try {
        const raw = io.stdin ? await io.stdin() : "";
        const root = repoRoot(io.cwd);
        const cfg = loadConfig(root);
        const l = loader(root, cfg, io.env, now);
        try {
          const out = await handleHook(raw, root, () => l.load(false), l.cache);
          if (out) io.stdout(out);
        } finally {
          l.cache.close();
        }
      } catch (err) {
        io.stderr(`prodtruth hook: ${(err as Error).message}`);
      }
      return 0;
    }
    const root = repoRoot(io.cwd);
    const limit = v.limit === undefined ? undefined : Number(v.limit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 1000)) throw new UsageError("--limit must be a whole number from 1 to 1000.");

    if (command === "init") {
      const path = join(root, CONFIG_FILE);
      if (existsSync(path)) throw new UsageError(`${CONFIG_FILE} already exists; edit it instead.`);
      let sentry: { sentryOrg?: string; sentryProject?: string } = {};
      if (v.sentry) {
        const m = /^([\w.-]+)\/([\w.-]+)$/.exec(v.sentry);
        if (!m) throw new UsageError('--sentry takes "org/project" (the slugs in your Sentry URLs).');
        sentry = { sentryOrg: m[1]!, sentryProject: m[2]! };
      }
      writeFileSync(path, INIT_CONFIG({ ...(v.import ? { importPath: v.import } : {}), ...sentry }));
      if (!v.quiet)
        io.stdout(
          [
            `wrote ${CONFIG_FILE}`,
            "",
            "Next:",
            `  1. Export span statistics to ${v.import ?? "telemetry/spans.csv"} (columns: file, function, calls, errors, p50ms, p95ms, windowStart, windowEnd, release; see docs/guide.md)${v.sentry ? `\n     and set SENTRY_AUTH_TOKEN (read-only: project:read, event:read)` : ""}`,
            "  2. Check the mapping:   prodtruth check",
            "  3. Add the MCP server to your agent, from this repository:",
            "       claude mcp add prodtruth -- npx -y prodtruth serve",
            '     or in an MCP config: { "mcpServers": { "prodtruth": { "command": "npx", "args": ["-y", "prodtruth", "serve"] } } }',
          ].join("\n"),
        );
      return 0;
    }

    if (command === "hook" && v.install) {
      const r = installHook(root);
      io.stdout(r.added ? `added the prodtruth hook to ${r.path} (after Read, before Edit and Write)` : `${r.path} already has the prodtruth hook`);
      return 0;
    }
    const cfg = loadConfig(root);
    const l = loader(root, cfg, io.env, now);
    try {
      if (command === "serve") {
        if (!io.serve) throw new UsageError("serve needs a terminal-less stdio connection; your agent starts it.");
        await io.serve({ load: (refresh) => l.load(refresh || v.refresh), version: VERSION });
        return 0;
      }
      const data = await l.load(v.refresh);
      for (const s of data.sources.filter((x) => x.error)) io.stderr(`warning: ${s.name}: ${s.error}`);
      const out = (value: unknown, text: () => string) => (v.json ? io.stdout(JSON.stringify(value, null, 2)) : !v.quiet && io.stdout(text()));
      const list = (fs: Facts[], empty: string) => (fs.length ? fs.map((f) => describe(f, plain)).join("\n\n") : empty);

      switch (command) {
        case "facts": {
          if (rest.length !== 1) throw new UsageError("Usage: prodtruth facts <file> or <file#function>");
          const q = rest[0]!.includes("#") ? { symbol: rest[0]! } : { file: rest[0]! };
          const fs = factsFor(data, q);
          out({ facts: fs }, () => list(fs, "No functions found in that file."));
          return 0;
        }
        case "hot": {
          const fs = hotPaths(data, limit ?? 20);
          out({ hot: fs }, () => list(fs, "No hot paths in the data."));
          return 0;
        }
        case "errors": {
          const fs = errorProne(data, limit ?? 20);
          out({ errorProne: fs }, () => list(fs, "No error-prone functions in the data."));
          return 0;
        }
        case "unobserved": {
          const u = unobserved(data, limit ?? 50);
          out(u, () => (u.candidates.length ? `${u.caveat}\nWindow: ${u.window}\n\n${u.candidates.map((f) => `${f.symbol}  (lines ${f.lines[0]}–${f.lines[1]})`).join("\n")}` : "No unobserved functions in traced files."));
          return 0;
        }
        case "prune": {
          const r = prune(data, limit ?? 50);
          out(r, () => renderPrune(r));
          return 0;
        }
        case "map": {
          const file = v.out ?? "prodtruth-map.html";
          const h = renderHeatmap(data, basename(root));
          writeFileSync(join(io.cwd, file), h.html);
          out({ file: join(io.cwd, file), files: h.files, functions: h.functions, ranShare: h.ranShare }, () => `wrote ${file}: ${h.functions} functions in ${h.files} traced files, ${Math.round(h.ranShare * 100)}% of their code ran in production`);
          return 0;
        }
        case "annotate": {
          const base = rest[0] ?? defaultBase(root);
          for (const a of renderAnnotations(prImpact(data, base))) io.stdout(a);
          return 0;
        }
        case "impact":
        case "comment": {
          const base = rest[0] ?? defaultBase(root);
          const impact = prImpact(data, base);
          if (command === "comment") {
            const md = renderComment(impact, { always: v.always });
            if (v.json) io.stdout(JSON.stringify({ comment: md ?? null, impact }, null, 2));
            else if (md) io.stdout(md);
            return 0;
          }
          out(impact, () =>
            impact.touched.length
              ? `${impact.touched.length} function${impact.touched.length === 1 ? "" : "s"} changed since ${base}: ${impact.hot.length} hot, ${impact.errorProne.length} error-prone, ${impact.unobserved.length} unobserved\n\n${impact.touched.map((f) => `${f.change === "removed" ? "[removed] " : ""}${describe(f, plain)}`).join("\n\n")}`
              : `No functions changed since ${base}.`,
          );
          return impact.hot.length || impact.errorProne.length ? 1 : 0;
        }
        case "check": {
          const top = [...data.mapped, ...data.unmapped].filter((m) => m.obs.calls !== undefined).sort((a, b) => (b.obs.calls ?? 0) - (a.obs.calls ?? 0));
          const topN = top.slice(0, Math.max(10, Math.ceil(top.length * 0.2)));
          const topMapped = topN.filter((m) => m.symbol).length;
          const total = data.mapped.length + data.unmapped.length;
          const report = {
            sources: data.sources,
            observations: total,
            mapped: data.mapped.length,
            topFunctions: { checked: topN.length, mapped: topMapped, share: topN.length ? topMapped / topN.length : 1 },
            malformedRows: data.rowErrors,
            unmapped: data.unmapped.map((m) => ({ file: m.obs.file, function: m.obs.function, source: m.obs.source, reason: m.reason })),
          };
          const problems = data.rowErrors.length > 0 || report.topFunctions.share < 0.9 || data.sources.some((s) => s.error);
          out(report, () =>
            [
              "Sources",
              ...data.sources.map((s) => `  ${s.name}: ${s.rows} row${s.rows === 1 ? "" : "s"}${s.cachedAgeSeconds !== undefined ? ` (cached ${s.cachedAgeSeconds}s ago)` : ""}${s.note ? ` (${s.note})` : ""}${s.error ? `  ${s.error}` : ""}`),
              "",
              `Mapped ${data.mapped.length} of ${total} observations to functions at HEAD (${head(root).slice(0, 7)}).`,
              `Top functions by calls: ${topMapped} of ${topN.length} mapped (${Math.round(report.topFunctions.share * 100)}%; the target is 90%).`,
              ...(data.rowErrors.length ? ["", "Malformed rows (skipped):", ...data.rowErrors.slice(0, 50).map((e) => `  ${e.file} row ${e.row}: ${e.message}`)] : []),
              ...(data.unmapped.length ? ["", "Not mapped:", ...data.unmapped.slice(0, 50).map((m) => `  ${m.obs.file} ${m.obs.function || "(no name)"}: ${m.reason}`)] : []),
            ].join("\n"),
          );
          return problems ? 1 : 0;
        }
        default:
          throw new UsageError(`Unknown command "${command}". Run prodtruth --help.`);
      }
    } finally {
      l.cache.close();
    }
  } catch (err) {
    if (err instanceof UsageError || err instanceof ConfigError || err instanceof SourceError || err instanceof GitError || err instanceof QueryError) {
      io.stderr(`prodtruth: ${err.message}`);
      return 2;
    }
    io.stderr(`prodtruth: unexpected error: ${(err as Error).stack ?? String(err)}`);
    return 2;
  }
}

/** N1: the demo story, computed for real on the demo repository. */
async function runDemo(dirArg: string | undefined, io: CliIo, plain: boolean): Promise<number> {
  const dir = dirArg ? resolve(io.cwd, dirArg) : mkdtempSync(join(tmpdir(), "prodtruth-demo-"));
  if (dirArg && existsSync(dir) && readdirSync(dir).length) throw new UsageError(`${dir} isn't empty; pass a new or empty directory.`);
  createDemo(dir);
  const cfg = loadConfig(dir);
  const env = { ...io.env, PRODTRUTH_CACHE_DIR: mkdtempSync(join(tmpdir(), "prodtruth-demo-cache-")) };
  const l = loader(dir, cfg, env, () => DEMO_NOW);
  try {
    const data = await l.load(true);
    const all = data.repo.files.flatMap((f) => data.repo.symbols(f).map((s) => ({ s, f: data.facts.get(`${s.file}#${s.qualified}`) })));
    // What a static view sees: functions nothing in the repository's code calls or mentions.
    const uncalled = all.filter(({ s }) => !mentions(dir, s.name).some((m) => langOf(m.file) && !(m.file === s.file && m.line >= s.start && m.line <= s.end)));
    // Busiest first, then quiet-on-purpose, then the rest.
    uncalled.sort((a, b) => (b.f?.calls?.perMinute ?? (b.f?.quiet ? -1 : -2)) - (a.f?.calls?.perMinute ?? (a.f?.quiet ? -1 : -2)));
    const pr = prune(data);
    const sure = new Set(pr.candidates.filter((c) => c.confidence === "high").map((c) => c.symbol));
    const b = (s: string) => (plain ? s : `\x1b[1m${s}\x1b[0m`);
    const dim = (s: string) => (plain ? s : `\x1b[2m${s}\x1b[0m`);
    const width = Math.max(...uncalled.map(({ s }) => s.qualified.length));
    const verdict = (f: Facts | undefined, id: string) => {
      if (f?.calls) return `${f.labels.includes("hot") ? "🔥 hot," : "runs,"} ${num(f.calls.perMinute)} calls/min   KEEP: called from outside this repository`;
      if (f?.labels.includes("scheduled")) return `⏰ scheduled (${f.quiet})   KEEP`;
      if (f?.labels.includes("flag-off")) return `🚩 behind an off flag (${f.quiet})   KEEP`;
      if (sure.has(id)) return `💤 0 calls in 14 days, file is busy, not scheduled   safe to delete (ask first)`;
      return f?.labels.includes("unobserved") ? "💤 no calls in the window   ask before deleting" : "no production data";
    };
    io.stdout(
      [
        b("prodtruth demo") + dim(`  a small payments service with 14 days of made-up production telemetry`),
        dim(`repository: ${dir}`),
        "",
        `${b("1.")} A coding agent is asked to "delete dead code". Nothing in this repository calls these ${uncalled.length} functions:`,
        ...uncalled.map(({ s }) => `     ${s.file}#${s.qualified}`),
        "",
        `${b("2.")} prodtruth adds what production knows:`,
        ...uncalled.map(({ s, f }) => `     ${s.qualified.padEnd(width)}   ${verdict(f, `${s.file}#${s.qualified}`)}`),
        "",
        `   Going by the code alone, all ${uncalled.length} look deletable. Production uses ${uncalled.filter(({ f }) => f?.calls || f?.quiet).length} of them; ${uncalled.filter(({ s }) => sure.has(`${s.file}#${s.qualified}`)).length} can go (ask first).`,
        "",
        `${b("3.")} Try it there:`,
        `     cd ${dir}`,
        "     npx prodtruth facts src/billing/webhooks.ts      facts for every function in a file",
        "     npx prodtruth prune                              the deletion checklist",
        "     npx prodtruth map && open prodtruth-map.html     the production heatmap",
        "     claude mcp add prodtruth -- npx -y prodtruth serve",
        "",
        dim("To use it on your own code: npx prodtruth init (in your repository)."),
      ].join("\n"),
    );
    return 0;
  } finally {
    l.cache.close();
  }
}
