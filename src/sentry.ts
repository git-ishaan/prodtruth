/** F1: Sentry issues → per-function error counts, through read-only API calls. Event payloads are never kept. */
import type { Observation } from "./observations.js";
import { SourceError } from "./observations.js";
import { scrub } from "./scrub.js";

export interface SentryConfig {
  org: string;
  project: string;
  /** Name of the environment variable holding the token (never the token itself). */
  tokenEnv: string;
  baseUrl?: string;
  environment?: string;
  /** Most issues to read (each costs one request for its latest event). */
  maxIssues?: number;
}

interface SentryIssue {
  id: string;
  title: string;
  permalink?: string;
  count?: string | number;
  stats?: Record<string, [number, number][]>;
  metadata?: { filename?: string; function?: string };
}

interface Frame {
  filename?: string | null;
  absPath?: string | null;
  module?: string | null;
  function?: string | null;
  lineNo?: number | null;
  colNo?: number | null;
  inApp?: boolean | null;
}

interface SentryEvent {
  release?: { version?: string } | string | null;
  tags?: { key: string; value: string }[];
  entries?: { type: string; data?: { values?: { stacktrace?: { frames?: Frame[] } | null }[] } }[];
}

/** The frame an error is attributed to: the innermost in-app frame of the last exception (or the innermost frame). */
export function culpritFrame(event: SentryEvent): Frame | undefined {
  const exc = event.entries?.find((e) => e.type === "exception");
  const values = exc?.data?.values ?? [];
  for (let v = values.length - 1; v >= 0; v--) {
    const frames = values[v]?.stacktrace?.frames ?? [];
    const inApp = frames.filter((f) => f.inApp);
    const pick = (inApp.length ? inApp : frames).at(-1);
    if (pick) return pick;
  }
  return undefined;
}

const PERIOD_DAYS = 14;

/**
 * Reads unresolved issues from the last 14 days and the latest event of each, and returns one observation per
 * issue at its culprit frame. Only titles (scrubbed of personal data and secrets), links, counts, file, function, line and
 * release are kept.
 */
export async function fetchSentry(cfg: SentryConfig, env: NodeJS.ProcessEnv, now = new Date()): Promise<Observation[]> {
  const token = env[cfg.tokenEnv];
  if (!token) throw new SourceError(`Sentry: set ${cfg.tokenEnv} to an auth token with read-only scopes (project:read, event:read).`);
  const base = (cfg.baseUrl ?? "https://sentry.io").replace(/\/$/, "");
  const get = async (path: string): Promise<{ body: unknown; next?: string }> => {
    let res: Response;
    try {
      res = await fetch(path.startsWith("http") ? path : `${base}${path}`, { headers: { authorization: `Bearer ${token}`, accept: "application/json", "user-agent": "prodtruth" } });
    } catch (err) {
      throw new SourceError(`Sentry: couldn't reach ${base} (${(err as Error).message}).`);
    }
    if (res.status === 401) throw new SourceError(`Sentry rejected the token in ${cfg.tokenEnv} (401).`);
    if (res.status === 403) throw new SourceError(`Sentry: the token in ${cfg.tokenEnv} can't read ${cfg.org}/${cfg.project} (403). It needs project:read and event:read.`);
    if (res.status === 404) throw new SourceError(`Sentry: ${cfg.org}/${cfg.project} not found (404). Check org and project slugs in prodtruth.json.`);
    if (!res.ok) throw new SourceError(`Sentry returned ${res.status} for ${path}.`);
    const link = res.headers.get("link") ?? "";
    const next = /<([^>]+)>;\s*rel="next";\s*results="true"/.exec(link)?.[1];
    return { body: await res.json(), ...(next ? { next } : {}) };
  };
  const max = cfg.maxIssues ?? 100;
  const q = new URLSearchParams({ statsPeriod: `${PERIOD_DAYS}d`, query: "is:unresolved", limit: String(Math.min(100, max)) });
  if (cfg.environment) q.set("environment", cfg.environment);
  const issues: SentryIssue[] = [];
  let url: string | undefined = `/api/0/projects/${encodeURIComponent(cfg.org)}/${encodeURIComponent(cfg.project)}/issues/?${q}`;
  while (url && issues.length < max) {
    const page = await get(url);
    if (!Array.isArray(page.body)) throw new SourceError("Sentry: unexpected response for the issue list.");
    issues.push(...(page.body as SentryIssue[]));
    url = page.next;
  }
  const windowEnd = now.toISOString();
  const windowStart = new Date(now.getTime() - PERIOD_DAYS * 86_400_000).toISOString();
  const out: Observation[] = [];
  for (const issue of issues.slice(0, max)) {
    // The count within the window comes from the stats buckets when Sentry returns them.
    const buckets = issue.stats?.[`${PERIOD_DAYS}d`];
    const count = buckets ? buckets.reduce((s, b) => s + (b[1] ?? 0), 0) : Number(issue.count ?? 0);
    if (!count) continue;
    const event = (await get(`/api/0/organizations/${encodeURIComponent(cfg.org)}/issues/${encodeURIComponent(issue.id)}/events/latest/`)).body as SentryEvent;
    const frame = culpritFrame(event);
    const file = frame?.absPath || frame?.filename || frame?.module || issue.metadata?.filename;
    const fn = frame?.function || issue.metadata?.function;
    if (!file || !fn) continue;
    const release = typeof event.release === "string" ? event.release : (event.release?.version ?? event.tags?.find((t) => t.key === "release")?.value);
    out.push({
      file,
      function: fn,
      ...(frame?.lineNo ? { line: frame.lineNo } : {}),
      ...(frame?.colNo ? { column: frame.colNo } : {}),
      errors: count,
      windowStart,
      windowEnd,
      ...(release ? { release } : {}),
      source: "sentry",
      issues: [{ title: scrub(issue.title).slice(0, 200), ...(issue.permalink ? { url: issue.permalink } : {}), count }],
    });
  }
  return out;
}
