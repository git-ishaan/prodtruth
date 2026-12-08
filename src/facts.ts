/** Per-symbol runtime facts: calls, errors, latency, labels and guidance, always with window, source and release. */
import type { Mapped } from "./map.js";
import type { Issue, Source } from "./observations.js";
import type { Repo } from "./map.js";
import type { Symbol } from "./symbols.js";

export interface Thresholds {
  /** Hot: in the top share of symbols by calls (0.05 = top 5%)… */
  hotTopShare: number;
  /** …or more than this many calls per minute. */
  hotPerMinute: number;
  /** Error-prone: error rate above this (0.01 = 1%)… */
  errorRate: number;
  /** …or more than this many errors per day. */
  errorsPerDay: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = { hotTopShare: 0.05, hotPerMinute: 1000, errorRate: 0.01, errorsPerDay: 100 };

export type Label = "hot" | "error-prone" | "unobserved" | "scheduled" | "flag-off";

/** Why a function with no calls is expected to be quiet: it runs on a schedule, or sits behind a flag that's off. */
export interface Quiet {
  label: "scheduled" | "flag-off";
  /** "0 3 1 * * in deploy/ledger-cronjob.yaml", or 'flag "legacy-discount" is off in flags.json'. */
  why: string;
}

export interface Drift {
  release: string;
  /** Commits on HEAD since the release; undefined when the release isn't a git revision here. */
  headDriftCommits?: number;
  /** The symbol's file changed between the release and HEAD. */
  fileChanged?: boolean;
  note?: string;
}

export interface Facts {
  symbol: string;
  file: string;
  name: string;
  lines: [number, number];
  dataWindow: string;
  windowStart: string;
  windowEnd: string;
  sources: Source[];
  release?: Drift;
  calls?: { total: number; perMinute: number; source: Source[] };
  errors?: { total: number; perDay: number; rate?: number; topIssues: Issue[]; source: Source[] };
  latency?: { p50ms?: number; p95ms?: number };
  labels: Label[];
  /** For scheduled and flag-off: where the schedule or flag is. */
  quiet?: string;
  guidance: string;
}

export const symbolId = (s: Symbol) => `${s.file}#${s.qualified}`;

export const UNOBSERVED_CAVEAT =
  "No calls were observed in this window. That is not proof the code is unused: scheduled jobs (cron, queues), rare error paths, feature-flagged code, admin tools, and services that aren't sampled or traced can still run it. Ask the user before deleting it.";

const days = (ms: number) => ms / 86_400_000;
const fmtDays = (n: number) => `${Math.round(n * 10) / 10} day${Math.round(n * 10) / 10 === 1 ? "" : "s"}`;

export function windowLabel(start: string, end: string): string {
  return `${start.slice(0, 10)} to ${end.slice(0, 10)} (${fmtDays(days(Date.parse(end) - Date.parse(start)))})`;
}

export function guidance(labels: Label[], f: Pick<Facts, "calls" | "errors" | "quiet">): string {
  const parts: string[] = [];
  if (labels.includes("hot")) parts.push(`Hot path (about ${Math.round(f.calls!.perMinute).toLocaleString("en-US")} calls/min). Keep behavior identical, add or run tests before refactoring, and measure before "optimizing".`);
  if (labels.includes("error-prone")) {
    // Either threshold can trigger the label, so show both numbers.
    const perDay = `about ${Math.round(f.errors!.perDay).toLocaleString("en-US")} errors/day`;
    parts.push(`Error-prone (${f.errors!.rate !== undefined ? `${(f.errors!.rate * 100).toFixed(2)}% of calls fail, ${perDay}` : perDay}). Read the top issues before changing error handling here.`);
  }
  if (labels.includes("unobserved")) parts.push(UNOBSERVED_CAVEAT);
  if (labels.includes("scheduled")) parts.push(`Runs on a schedule (${f.quiet}), so no calls in the window is expected. Not dead code: keep it unless the schedule is removed too.`);
  if (labels.includes("flag-off")) parts.push(`Behind a feature flag that's off in production (${f.quiet}), so no calls is expected. Not dead code: ask the user before deleting flagged code.`);
  if (!parts.length) parts.push(f.calls ? "Runs in production, but isn't hot or error-prone. Normal care." : f.errors ? "Has errors in production; no call counts available." : "No production data for this symbol.");
  return parts.join(" ");
}

export interface FactsOptions {
  thresholds: Thresholds;
  /** Release (git revision) → drift info, computed by the caller (it needs git). */
  drift: (release: string, file: string) => Drift;
  /** Functions expected to be quiet (scheduled jobs, flagged-off code), by symbol id. */
  quiet?: Map<string, Quiet>;
}

/**
 * Aggregates mapped observations into facts per symbol, and marks symbols in instrumented files that
 * have no call observations as unobserved. Sentry errors count as errors, never as calls.
 */
export function buildFacts(mapped: Mapped[], repo: Repo, o: FactsOptions): { facts: Map<string, Facts>; window: { start: string; end: string } | undefined } {
  const groups = new Map<string, { sym: Symbol; items: Mapped[] }>();
  for (const m of mapped) {
    if (!m.symbol) continue;
    const id = symbolId(m.symbol);
    const g = groups.get(id);
    if (g) g.items.push(m);
    else groups.set(id, { sym: m.symbol, items: [m] });
  }
  const all = mapped.map((m) => m.obs);
  const window = all.length ? { start: all.map((x) => x.windowStart).sort()[0]!, end: all.map((x) => x.windowEnd).sort().at(-1)! } : undefined;
  const facts = new Map<string, Facts>();
  for (const [id, { sym, items }] of groups) {
    const obs = items.map((i) => i.obs);
    const start = obs.map((x) => x.windowStart).sort()[0]!;
    const end = obs.map((x) => x.windowEnd).sort().at(-1)!;
    const minutes = Math.max(1, (Date.parse(end) - Date.parse(start)) / 60_000);
    const spanObs = obs.filter((x) => x.source !== "sentry");
    const callObs = spanObs.filter((x) => x.calls !== undefined);
    const sources = [...new Set(obs.map((x) => x.source))];
    const f: Facts = { symbol: id, file: sym.file, name: sym.qualified, lines: [sym.start, sym.end], dataWindow: windowLabel(start, end), windowStart: start, windowEnd: end, sources, labels: [], guidance: "" };
    if (callObs.length) {
      const total = callObs.reduce((s, x) => s + x.calls!, 0);
      f.calls = { total, perMinute: total / minutes, source: [...new Set(callObs.map((x) => x.source))] };
    }
    // Errors: span error counts when spans report them (they share a denominator with calls); otherwise Sentry events.
    const spanErr = spanObs.filter((x) => x.errors !== undefined);
    const sentry = obs.filter((x) => x.source === "sentry");
    const errTotal = spanErr.length ? spanErr.reduce((s, x) => s + x.errors!, 0) : sentry.reduce((s, x) => s + (x.errors ?? 0), 0);
    const issues = sentry.flatMap((x) => x.issues ?? []).sort((a, b) => b.count - a.count).slice(0, 5);
    if (spanErr.length || sentry.length) {
      const rate = spanErr.length && f.calls?.total ? spanErr.reduce((s, x) => s + x.errors!, 0) / f.calls.total : undefined;
      f.errors = { total: errTotal, perDay: errTotal / Math.max(1 / 1440, days(Date.parse(end) - Date.parse(start))), ...(rate !== undefined ? { rate } : {}), topIssues: issues, source: [...new Set([...(spanErr.length ? spanErr.map((x) => x.source) : []), ...(sentry.length ? ["sentry" as const] : [])])] };
    }
    const p50 = obs.map((x) => x.p50ms).filter((x): x is number => x !== undefined);
    const p95 = obs.map((x) => x.p95ms).filter((x): x is number => x !== undefined);
    // Several rows for one symbol (services, releases): report the worst, since percentiles can't be averaged.
    if (p50.length || p95.length) f.latency = { ...(p50.length ? { p50ms: Math.max(...p50) } : {}), ...(p95.length ? { p95ms: Math.max(...p95) } : {}) };
    const release = obs.map((x) => x.release).filter((x): x is string => Boolean(x)).sort().at(-1);
    if (release) f.release = o.drift(release, sym.file);
    facts.set(id, f);
  }
  // Labels. Hot: top share by calls, or above the per-minute threshold.
  const byCalls = [...facts.values()].filter((f) => f.calls && f.calls.total > 0).sort((a, b) => b.calls!.total - a.calls!.total);
  const topN = Math.ceil(byCalls.length * o.thresholds.hotTopShare);
  byCalls.forEach((f, i) => {
    if (i < topN || f.calls!.perMinute > o.thresholds.hotPerMinute) f.labels.push("hot");
  });
  for (const f of facts.values()) {
    if (f.errors && ((f.errors.rate !== undefined && f.errors.rate > o.thresholds.errorRate) || f.errors.perDay > o.thresholds.errorsPerDay)) f.labels.push("error-prone");
  }
  // Unobserved: no calls in the window, in a file where tracing did observe something (so it was reachable).
  const instrumentedFiles = new Set([...facts.values()].filter((f) => f.calls).map((f) => f.file));
  if (window)
    for (const file of instrumentedFiles)
      for (const sym of repo.symbols(file)) {
        const id = symbolId(sym);
        const existing = facts.get(id);
        if (existing?.calls) continue;
        const f: Facts = existing ?? { symbol: id, file: sym.file, name: sym.qualified, lines: [sym.start, sym.end], dataWindow: windowLabel(window.start, window.end), windowStart: window.start, windowEnd: window.end, sources: [], labels: [], guidance: "" };
        const q = o.quiet?.get(id);
        if (q) (f.labels.push(q.label), (f.quiet = q.why));
        else f.labels.push("unobserved");
        facts.set(id, f);
      }
  for (const f of facts.values()) f.guidance = guidance(f.labels, f);
  return { facts, window };
}
