/** The MCP server: four read-only tools and the instructions that tell agents when to use them. */
import { execFileSync } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { factsFor, hotPaths, prImpact, QueryError, unobserved, type Loaded } from "./engine.js";
import { GitError } from "./git.js";
import { SourceError } from "./observations.js";

/** F6: what agents are told when they connect. */
export const INSTRUCTIONS = [
  "prodtruth gives production facts about functions in this repository: how often each runs, how often it fails, and which ones had no calls in the data window. Facts come from the team's own telemetry (span statistics, Sentry, tracing backends) and always state their window, source and release.",
  "",
  "Call get_runtime_facts on a function before you:",
  "- delete it, or delete code that looks unused;",
  "- refactor, rewrite or 'optimize' it;",
  "- change its error handling, retries or timeouts.",
  "Call pr_impact before finishing a change, to see whether it touches hot or error-prone code.",
  "",
  "How to act on the labels:",
  "- hot: keep behavior identical. Add or run tests first, measure before optimizing, and say in your summary that this is a hot path.",
  "- error-prone: read the top issues before changing error handling; don't hide errors.",
  "- unobserved: no calls were seen in the window. That is NOT proof it's unused (scheduled jobs, rare paths, flags, unsampled services). Never delete it on that basis alone: tell the user and ask first.",
  "- scheduled / flag-off: quiet on purpose (a cron job, or a feature flag that's off in production). Not dead code.",
  "- no data: the telemetry doesn't cover this code; nothing is known either way.",
  "A function that runs in production is used even when nothing in this repository calls it (routes, handlers, reflection, other services).",
  "If release drift is reported (the file changed since the release the data came from), say that the facts may describe older code.",
].join("\n");

const factShape = z
  .object({
    symbol: z.string(),
    file: z.string(),
    name: z.string(),
    lines: z.tuple([z.number(), z.number()]),
    dataWindow: z.string(),
    sources: z.array(z.string()),
    labels: z.array(z.enum(["hot", "error-prone", "unobserved", "scheduled", "flag-off"])),
    guidance: z.string(),
  })
  .passthrough();

const ok = (value: object): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value as Record<string, unknown> });

/** A5: errors come back as structured results, not exceptions. */
export function errorResult(err: unknown): CallToolResult {
  const code = err instanceof QueryError ? err.code : err instanceof SourceError ? "source_error" : err instanceof GitError ? "git_error" : "internal_error";
  const message = (err as Error).message ?? String(err);
  return { content: [{ type: "text", text: JSON.stringify({ error: { code, message } }) }], isError: true };
}

export interface ServerDeps {
  /** Loads (or reuses cached) facts; refresh bypasses the cache. */
  load: (refresh: boolean) => Promise<Loaded>;
  version: string;
}

const meta = (l: Loaded) => ({
  window: l.window ? `${l.window.start} to ${l.window.end}` : "no data",
  head: l.head,
  sources: l.sources.map((s) => ({ name: s.name, rows: s.rows, ...(s.cachedAgeSeconds !== undefined ? { cachedAgeSeconds: s.cachedAgeSeconds } : {}), ...(s.error ? { error: s.error } : {}) })),
});
const metaShape = { meta: z.object({ window: z.string(), head: z.string(), sources: z.array(z.object({ name: z.string(), rows: z.number() }).passthrough()) }) };

export function createServer(deps: ServerDeps): McpServer {
  const server = new McpServer({ name: "prodtruth", version: deps.version }, { instructions: INSTRUCTIONS });
  const readOnly = { readOnlyHint: true, openWorldHint: true } as const;
  const refresh = z.boolean().optional().describe("Bypass the cache and query the backends again.");

  server.registerTool(
    "get_runtime_facts",
    {
      title: "Production facts for a function",
      description: "Calls, errors, latency, labels (hot, error-prone, unobserved) and guidance for one function, or for every function in a file. Call before deleting, refactoring or changing error handling.",
      inputSchema: { symbol: z.string().optional().describe('"path/to/file.ts#functionName" (or "#Class.method")'), file: z.string().optional().describe("A file path relative to the repository root"), function: z.string().optional().describe("With file: a function name"), refresh },
      outputSchema: { facts: z.array(factShape), ...metaShape },
      annotations: readOnly,
    },
    async ({ symbol, file, function: fn, refresh: r }) => {
      try {
        const l = await deps.load(Boolean(r));
        return ok({ facts: factsFor(l, { ...(symbol ? { symbol } : {}), ...(file ? { file } : {}), ...(fn ? { function: fn } : {}) }), meta: meta(l) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "list_hot_paths",
    {
      title: "Hot paths",
      description: "The functions that run most in production (top 5% by calls or over 1,000 calls/min by default). Changes here need tests and care.",
      inputSchema: { limit: z.number().int().min(1).max(200).optional(), pathPrefix: z.string().optional().describe("Only files under this path"), refresh },
      outputSchema: { hot: z.array(factShape), ...metaShape },
      annotations: readOnly,
    },
    async ({ limit, pathPrefix, refresh: r }) => {
      try {
        const l = await deps.load(Boolean(r));
        return ok({ hot: hotPaths(l, limit ?? 20, pathPrefix), meta: meta(l) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "list_unobserved",
    {
      title: "Functions with no observed calls",
      description: "Functions in traced files that had no calls in the data window. Candidates for cleanup ONLY after asking the user: every result carries a caveat, because unobserved is not unused.",
      inputSchema: { limit: z.number().int().min(1).max(500).optional(), pathPrefix: z.string().optional(), refresh },
      outputSchema: { caveat: z.string(), window: z.string(), candidates: z.array(factShape.extend({ caveat: z.string() })), ...metaShape },
      annotations: readOnly,
    },
    async ({ limit, pathPrefix, refresh: r }) => {
      try {
        const l = await deps.load(Boolean(r));
        return ok({ ...unobserved(l, limit ?? 50, pathPrefix), meta: meta(l) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "pr_impact",
    {
      title: "What a change touches in production",
      description: "Functions changed or removed between a base revision and HEAD, with their production facts. Use before finishing a change.",
      inputSchema: { base: z.string().optional().describe("Base revision (default origin/main, then main)"), head: z.string().optional().describe("Head revision (default HEAD)"), refresh },
      outputSchema: { base: z.string(), head: z.string(), touched: z.array(factShape.extend({ change: z.enum(["modified", "removed"]) })), hot: z.array(z.string()), errorProne: z.array(z.string()), unobserved: z.array(z.string()), ...metaShape },
      annotations: readOnly,
    },
    async ({ base, head, refresh: r }) => {
      try {
        const l = await deps.load(Boolean(r));
        return ok({ ...prImpact(l, base ?? defaultBase(l.root), head ?? "HEAD"), meta: meta(l) });
      } catch (err) {
        return errorResult(err);
      }
    },
  );
  return server;
}


/** origin/main if it exists, else main, else master. */
export function defaultBase(root: string): string {
  for (const ref of ["origin/main", "main", "origin/master", "master"]) {
    try {
      execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: root, stdio: "ignore" });
      return ref;
    } catch {
      // try the next
    }
  }
  throw new QueryError("bad_request", "No base revision given and no origin/main, main or master exists. Pass base.");
}
