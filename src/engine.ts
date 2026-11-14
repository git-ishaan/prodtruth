/** Loads every configured source, maps it to the current code and answers the questions the tools ask. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fetchDatadog, fetchHoneycomb, fetchTempo } from "./backends.js";
import { Cache, cacheKey } from "./cache.js";
import type { Config } from "./config.js";
import { buildFacts, guidance, symbolId, UNOBSERVED_CAVEAT, windowLabel, type Facts } from "./facts.js";
import { changedLines, driftFor, fileAt, head, trackedFiles } from "./git.js";
import { cleanPath, functionCandidates, loadSourceMap, mapObservation, originalPosition, repoIndex, type Mapped, type Repo, type SourceMap } from "./map.js";
import { parseImport, SourceError, type Observation } from "./observations.js";
import { fetchSentry } from "./sentry.js";
import { extractSymbols, type Symbol } from "./symbols.js";

export interface SourceStatus {
  name: string;
  rows: number;
  /** Seconds since the cached copy was fetched, when it came from the cache. */
  cachedAgeSeconds?: number;
  error?: string;
}

export interface Loaded {
  root: string;
  head: string;
  repo: Repo;
  facts: Map<string, Facts>;
  window?: { start: string; end: string };
  mapped: Mapped[];
  unmapped: Mapped[];
  rowErrors: { file: string; row: number; message: string }[];
  sources: SourceStatus[];
  loadedAt: string;
  thresholds: Config["thresholds"];
}

export interface LoadOptions {
  refresh?: boolean;
  now?: Date;
  cache?: Cache;
  fetchImpl?: typeof fetch;
}

/** Applies configured source maps to frames from bundled files. */
function applySourceMaps(obs: Observation[], cfg: Config, root: string): Observation[] {
  if (!cfg.sourceMaps.length) return obs;
  const maps = new Map<string, SourceMap | undefined>();
  return obs.map((o) => {
    const entry = cfg.sourceMaps.find((s) => cleanPath(o.file).endsWith(cleanPath(s.file)));
    if (!entry || !o.line) return o;
    if (!maps.has(entry.map)) maps.set(entry.map, loadSourceMap(join(root, entry.map)));
    const m = maps.get(entry.map);
    const pos = m && originalPosition(m, o.line, o.column ?? 1);
    // Minified function names are meaningless; the original line finds the function.
    return pos ? { ...o, file: pos.source, line: pos.line, function: "" } : o;
  });
}

export async function load(root: string, cfg: Config, env: NodeJS.ProcessEnv, o: LoadOptions = {}): Promise<Loaded> {
  const now = o.now ?? new Date();
  const repo = repoIndex(root, trackedFiles(root));
  const sources: SourceStatus[] = [];
  const rowErrors: Loaded["rowErrors"] = [];
  const observations: Observation[] = [];
  for (const file of cfg.import) {
    const path = join(root, file);
    if (!existsSync(path)) {
      sources.push({ name: file, rows: 0, error: `${file} not found. Export span statistics there (see docs/guide.md, "Import format").` });
      continue;
    }
    try {
      const r = parseImport(readFileSync(path, "utf8"), file);
      observations.push(...r.rows);
      rowErrors.push(...r.errors.map((e) => ({ file, ...e })));
      sources.push({ name: file, rows: r.rows.length, ...(r.errors.length ? { error: `${r.errors.length} malformed row${r.errors.length === 1 ? "" : "s"} skipped (see prodtruth check)` } : {}) });
    } catch (err) {
      sources.push({ name: file, rows: 0, error: (err as Error).message });
    }
  }
  const window = { start: new Date(now.getTime() - cfg.windowDays * 86_400_000), end: now };
  // The cache key includes the day, so a cached window never drifts more than the TTL.
  const day = now.toISOString().slice(0, 10);
  const backends: [string, unknown, () => Promise<Observation[]>][] = [];
  if (cfg.sentry) backends.push(["sentry", cfg.sentry, () => fetchSentry(cfg.sentry!, env, now)]);
  if (cfg.tempo) backends.push(["tempo", cfg.tempo, () => fetchTempo(cfg.tempo!, env, window, o.fetchImpl)]);
  if (cfg.datadog) backends.push(["datadog", cfg.datadog, () => fetchDatadog(cfg.datadog!, env, window, o.fetchImpl)]);
  if (cfg.honeycomb) backends.push(["honeycomb", cfg.honeycomb, () => fetchHoneycomb(cfg.honeycomb!, env, window, o.fetchImpl)]);
  for (const [name, settings, fetchIt] of backends) {
    const key = cacheKey(name, settings, `${cfg.windowDays}d@${day}`);
    const hit = !o.refresh && o.cache ? o.cache.get<Observation[]>(key, cfg.cacheTtlSeconds) : undefined;
    if (hit) {
      observations.push(...hit.value);
      sources.push({ name, rows: hit.value.length, cachedAgeSeconds: hit.ageSeconds });
      continue;
    }
    try {
      const rows = await fetchIt();
      o.cache?.set(key, rows);
      observations.push(...rows);
      sources.push({ name, rows: rows.length });
    } catch (err) {
      if (!(err instanceof SourceError)) throw err;
      sources.push({ name, rows: 0, error: err.message });
    }
  }
  if (!observations.length && sources.every((s) => s.error)) throw new SourceError(`No telemetry could be loaded: ${sources.map((s) => `${s.name}: ${s.error}`).join(" ")}`);
  const all = applySourceMaps(observations, cfg, root).map((x) => mapObservation(x, repo, cfg.pathMap));
  const { facts, window: w } = buildFacts(all, repo, { thresholds: cfg.thresholds, drift: driftFor(root) });
  return { root, head: head(root), repo, facts, ...(w ? { window: w } : {}), mapped: all.filter((m) => m.symbol), unmapped: all.filter((m) => !m.symbol), rowErrors, sources, loadedAt: now.toISOString(), thresholds: cfg.thresholds };
}

export class QueryError extends Error {
  constructor(
    public code: "not_found" | "bad_request",
    message: string,
  ) {
    super(message);
  }
}

/** Facts for a symbol the telemetry never mentioned: say so plainly, without calling it unobserved. */
function noData(l: Loaded, s: Symbol): Facts {
  const instrumented = [...l.facts.values()].some((f) => f.file === s.file && f.calls);
  const w = l.window;
  return {
    symbol: symbolId(s),
    file: s.file,
    name: s.qualified,
    lines: [s.start, s.end],
    dataWindow: w ? windowLabel(w.start, w.end) : "no data",
    windowStart: w?.start ?? "",
    windowEnd: w?.end ?? "",
    sources: [],
    labels: [],
    guidance: instrumented ? guidance(["unobserved"], {}) : "No production data for this file: the telemetry doesn't cover it, so nothing is known about how it runs. Treat it with normal care.",
  };
}

/** Facts for "file#function", a file and function, or every symbol in a file. */
export function factsFor(l: Loaded, query: { symbol?: string; file?: string; function?: string }): Facts[] {
  let file = query.file;
  let fn = query.function;
  if (query.symbol) {
    const i = query.symbol.lastIndexOf("#");
    if (i < 1) throw new QueryError("bad_request", `"${query.symbol}" isn't a symbol; use "path/to/file.ts#functionName".`);
    file = query.symbol.slice(0, i);
    fn = query.symbol.slice(i + 1);
  }
  if (!file) throw new QueryError("bad_request", "Pass symbol (path#function) or file.");
  file = file.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!l.repo.files.includes(file)) throw new QueryError("not_found", `${file} isn't a tracked file in this repository (paths are relative to the repository root).`);
  const syms = l.repo.symbols(file);
  const chosen = fn ? syms.filter((s) => s.qualified === fn || s.name === fn) : syms;
  if (fn && !chosen.length) throw new QueryError("not_found", `No function "${fn}" in ${file}. Functions there: ${syms.slice(0, 20).map((s) => s.qualified).join(", ") || "none found"}.`);
  return chosen.map((s) => l.facts.get(symbolId(s)) ?? noData(l, s));
}

export function hotPaths(l: Loaded, limit = 20, prefix?: string): Facts[] {
  return [...l.facts.values()].filter((f) => f.labels.includes("hot") && (!prefix || f.file.startsWith(prefix))).sort((a, b) => (b.calls?.total ?? 0) - (a.calls?.total ?? 0)).slice(0, limit);
}

export function errorProne(l: Loaded, limit = 20, prefix?: string): Facts[] {
  return [...l.facts.values()].filter((f) => f.labels.includes("error-prone") && (!prefix || f.file.startsWith(prefix))).sort((a, b) => (b.errors?.total ?? 0) - (a.errors?.total ?? 0)).slice(0, limit);
}

export function unobserved(l: Loaded, limit = 50, prefix?: string): { caveat: string; window: string; candidates: (Facts & { caveat: string })[] } {
  const list = [...l.facts.values()].filter((f) => f.labels.includes("unobserved") && (!prefix || f.file.startsWith(prefix))).sort((a, b) => a.symbol.localeCompare(b.symbol)).slice(0, limit);
  return { caveat: UNOBSERVED_CAVEAT, window: l.window ? windowLabel(l.window.start, l.window.end) : "no data", candidates: list.map((f) => ({ ...f, caveat: UNOBSERVED_CAVEAT })) };
}

/**
 * Facts for a function the diff deletes. Its telemetry couldn't map to HEAD (the function is gone there),
 * so it's matched among the unmapped observations by file and name.
 */
function removedFacts(l: Loaded, s: Symbol): Facts | undefined {
  const obs = l.unmapped.filter((m) => m.file === s.file && functionCandidates(m.obs.function).name === s.name).map((m) => m.obs);
  if (!obs.length) return undefined;
  const start = obs.map((x) => x.windowStart).sort()[0]!;
  const end = obs.map((x) => x.windowEnd).sort().at(-1)!;
  const minutes = Math.max(1, (Date.parse(end) - Date.parse(start)) / 60_000);
  const calls = obs.filter((x) => x.source !== "sentry" && x.calls !== undefined).reduce((n, x) => n + x.calls!, 0);
  const errors = obs.reduce((n, x) => n + (x.errors ?? 0), 0);
  const perMinute = calls / minutes;
  const perDay = errors / (minutes / 1440);
  const minHot = Math.min(...[...l.facts.values()].filter((f) => f.labels.includes("hot")).map((f) => f.calls!.total));
  const labels: Facts["labels"] = [];
  if (calls && (perMinute > l.thresholds.hotPerMinute || calls >= minHot)) labels.push("hot");
  if (errors && ((calls && errors / calls > l.thresholds.errorRate) || perDay > l.thresholds.errorsPerDay)) labels.push("error-prone");
  const f: Facts = {
    symbol: symbolId(s),
    file: s.file,
    name: s.qualified,
    lines: [s.start, s.end],
    dataWindow: windowLabel(start, end),
    windowStart: start,
    windowEnd: end,
    sources: [...new Set(obs.map((x) => x.source))],
    ...(calls ? { calls: { total: calls, perMinute, source: [...new Set(obs.filter((x) => x.source !== "sentry").map((x) => x.source))] } } : {}),
    ...(errors ? { errors: { total: errors, perDay, ...(calls ? { rate: errors / calls } : {}), topIssues: obs.flatMap((x) => x.issues ?? []).slice(0, 5), source: [...new Set(obs.map((x) => x.source))] } } : {}),
    labels,
    guidance: "",
  };
  f.guidance = `${calls ? "This function still runs in production and this change deletes it. " : ""}${guidance(labels, f)}`;
  return f;
}

export interface Impact {
  base: string;
  head: string;
  touched: (Facts & { change: "modified" | "removed" })[];
  hot: string[];
  errorProne: string[];
  unobserved: string[];
}

/** Symbols a diff touches (added or changed lines on HEAD, removed lines on the base), with their facts. */
export function prImpact(l: Loaded, base: string, headRev = "HEAD"): Impact {
  const changes = changedLines(l.root, base, headRev);
  const seen = new Map<string, Facts & { change: "modified" | "removed" }>();
  const overlaps = (s: Symbol, ranges: [number, number][]) => ranges.some(([a, b]) => a <= s.end && b >= s.start);
  for (const c of changes) {
    if (c.file) for (const s of l.repo.symbols(c.file).filter((x) => overlaps(x, c.added))) seen.set(symbolId(s), { ...(l.facts.get(symbolId(s)) ?? noData(l, s)), change: "modified" });
    if (c.oldFile && c.removed.length) {
      let old: Symbol[] = [];
      try {
        old = extractSymbols(c.oldFile, fileAt(l.root, base, c.oldFile));
      } catch {
        old = [];
      }
      for (const s of old.filter((x) => overlaps(x, c.removed))) {
        const id = symbolId(s);
        if (seen.has(id)) continue;
        const stillThere = l.repo.symbols(c.oldFile).some((x) => symbolId(x) === id);
        const f = l.facts.get(id) ?? (stillThere ? undefined : removedFacts(l, s));
        seen.set(id, { ...(f ?? { ...noData(l, { ...s, file: c.oldFile }), symbol: id }), change: stillThere ? "modified" : "removed" });
      }
    }
  }
  const touched = [...seen.values()];
  const ids = (label: string) => touched.filter((t) => t.labels.includes(label as never)).map((t) => t.symbol);
  return { base, head: headRev, touched, hot: ids("hot"), errorProne: ids("error-prone"), unobserved: ids("unobserved") };
}
