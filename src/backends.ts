/**
 * F7: direct queries to tracing backends, grouped by the OpenTelemetry code attributes.
 * Each returns one observation per (file, function) with calls and errors over the window.
 * Read-only: every request is a query; tokens come from environment variables.
 */
import { SourceError, type Observation, type Source } from "./observations.js";

/** Current OTel names (code.function.name, code.file.path); older services may still send code.function / code.filepath. */
export interface Attrs {
  function: string;
  file: string;
}
export const DEFAULT_ATTRS: Attrs = { function: "code.function.name", file: "code.file.path" };

export interface TempoConfig {
  url: string;
  /** Optional bearer token or basic auth ("user:password") from this environment variable. */
  tokenEnv?: string;
  attrs?: Partial<Attrs>;
}
export interface DatadogConfig {
  site?: string;
  /** A personal or service access token (Bearer)… */
  tokenEnv?: string;
  /** …or the classic API and application key pair. */
  apiKeyEnv?: string;
  appKeyEnv?: string;
  service?: string;
  attrs?: Partial<Attrs>;
}
export interface HoneycombConfig {
  dataset: string;
  keyEnv: string;
  url?: string;
  attrs?: Partial<Attrs>;
}

export interface Window {
  start: Date;
  end: Date;
}

type Fetch = typeof fetch;

async function call(name: string, f: Fetch, url: string, init: RequestInit): Promise<unknown> {
  let res: Response;
  try {
    res = await f(url, { ...init, headers: { accept: "application/json", "user-agent": "prodtruth", ...(init.headers as Record<string, string>) } });
  } catch (err) {
    throw new SourceError(`${name}: couldn't reach ${new URL(url).host} (${(err as Error).message}).`);
  }
  if (res.status === 401 || res.status === 403) throw new SourceError(`${name} rejected the credentials (${res.status}). Use a read-only key with query access.`);
  if (res.status === 429) throw new SourceError(`${name} is rate limiting (429). Try again later; results are cached for an hour.`);
  if (!res.ok) throw new SourceError(`${name} returned ${res.status} ${res.statusText}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

const env = (e: NodeJS.ProcessEnv, name: string | undefined, what: string, backend: string) => {
  if (!name) return undefined;
  const v = e[name];
  if (!v) throw new SourceError(`${backend}: set ${name} to ${what}.`);
  return v;
};

function merge(rows: { file: string; fn: string; calls?: number; errors?: number }[], w: Window, source: Source): Observation[] {
  const by = new Map<string, Observation>();
  for (const r of rows) {
    if (!r.file || !r.fn) continue;
    const k = `${r.file}\0${r.fn}`;
    const o = by.get(k) ?? { file: r.file, function: r.fn, windowStart: w.start.toISOString(), windowEnd: w.end.toISOString(), source };
    if (r.calls !== undefined) o.calls = (o.calls ?? 0) + r.calls;
    if (r.errors !== undefined) o.errors = (o.errors ?? 0) + r.errors;
    by.set(k, o);
  }
  // Errors are a subset of calls; a backend that returned errors for a group it didn't count is reported as calls = errors.
  for (const o of by.values()) if (o.errors !== undefined && (o.calls === undefined || o.calls < o.errors)) o.calls = Math.max(o.calls ?? 0, o.errors);
  return [...by.values()];
}

/** Tempo: TraceQL metrics, count_over_time grouped by the code attributes. */
export async function fetchTempo(cfg: TempoConfig, e: NodeJS.ProcessEnv, w: Window, f: Fetch = fetch): Promise<Observation[]> {
  const a = { ...DEFAULT_ATTRS, ...cfg.attrs };
  const token = env(e, cfg.tokenEnv, "a Tempo token (or user:password)", "Tempo");
  const headers: Record<string, string> = token ? { authorization: token.includes(":") ? `Basic ${Buffer.from(token).toString("base64")}` : `Bearer ${token}` } : {};
  const step = `${Math.max(60, Math.round((w.end.getTime() - w.start.getTime()) / 1000))}s`;
  const by = `by (span.${a.file}, span.${a.function})`;
  const run = async (filter: string) => {
    const q = `{ span.${a.function} != nil${filter} } | count_over_time() ${by}`;
    const params = new URLSearchParams({ q, start: String(Math.floor(w.start.getTime() / 1000)), end: String(Math.floor(w.end.getTime() / 1000)), step });
    const body = (await call("Tempo", f, `${cfg.url.replace(/\/$/, "")}/api/metrics/query_range?${params}`, { headers })) as { series?: { labels?: { key: string; value?: Record<string, unknown> }[]; samples?: { value?: number | string }[] }[] };
    return (body.series ?? []).map((s) => {
      const label = (k: string) => {
        const l = s.labels?.find((x) => x.key === `span.${k}` || x.key === k);
        const v = l?.value ? Object.values(l.value)[0] : undefined;
        return typeof v === "string" ? v : "";
      };
      return { file: label(a.file), fn: label(a.function), n: (s.samples ?? []).reduce((t, x) => t + Number(x.value ?? 0), 0) };
    });
  };
  const calls = await run("");
  const errors = await run(" && status = error");
  return merge([...calls.map((c) => ({ file: c.file, fn: c.fn, calls: Math.round(c.n) })), ...errors.map((c) => ({ file: c.file, fn: c.fn, errors: Math.round(c.n) }))], w, "tempo");
}

/** Datadog: the spans aggregate API, count grouped by the code facets. */
export async function fetchDatadog(cfg: DatadogConfig, e: NodeJS.ProcessEnv, w: Window, f: Fetch = fetch): Promise<Observation[]> {
  const a = { ...DEFAULT_ATTRS, ...cfg.attrs };
  const token = env(e, cfg.tokenEnv, "a Datadog access token with apm_read", "Datadog");
  const apiKey = env(e, cfg.apiKeyEnv, "a Datadog API key", "Datadog");
  const appKey = env(e, cfg.appKeyEnv, "a Datadog application key with apm_read", "Datadog");
  if (!token && !(apiKey && appKey)) throw new SourceError("Datadog: set tokenEnv, or apiKeyEnv and appKeyEnv, in prodtruth.json.");
  const headers: Record<string, string> = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : { "DD-API-KEY": apiKey!, "DD-APPLICATION-KEY": appKey! }) };
  const url = `https://api.${cfg.site ?? "datadoghq.com"}/api/v2/spans/analytics/aggregate`;
  const run = async (query: string) => {
    const body = {
      data: {
        type: "aggregate_request",
        attributes: {
          compute: [{ aggregation: "count", type: "total" }],
          filter: { from: w.start.toISOString(), to: w.end.toISOString(), query },
          // At most 10,000 groups per request: 100 files × 100 functions.
          group_by: [
            { facet: `@${a.file}`, limit: 100 },
            { facet: `@${a.function}`, limit: 100 },
          ],
        },
      },
    };
    const res = (await call("Datadog", f, url, { method: "POST", headers, body: JSON.stringify(body) })) as { data?: { attributes?: { by?: Record<string, unknown>; compute?: Record<string, unknown> } }[] };
    return (res.data ?? []).map((b) => ({ file: String(b.attributes?.by?.[`@${a.file}`] ?? ""), fn: String(b.attributes?.by?.[`@${a.function}`] ?? ""), n: Number(b.attributes?.compute?.c0 ?? 0) }));
  };
  const scope = cfg.service ? `service:${cfg.service} ` : "";
  const calls = await run(`${scope}@${a.function}:*`.trim());
  const errors = await run(`${scope}@${a.function}:* status:error`.trim());
  return merge([...calls.map((c) => ({ file: c.file, fn: c.fn, calls: c.n })), ...errors.map((c) => ({ file: c.file, fn: c.fn, errors: c.n }))], w, "datadog");
}

/** Honeycomb: create a query, run it, poll for the result. Honeycomb queries cover at most 7 days. */
export async function fetchHoneycomb(cfg: HoneycombConfig, e: NodeJS.ProcessEnv, w: Window, f: Fetch = fetch, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<Observation[]> {
  const a = { ...DEFAULT_ATTRS, ...cfg.attrs };
  const key = env(e, cfg.keyEnv, "a Honeycomb API key with query access", "Honeycomb")!;
  const base = (cfg.url ?? "https://api.honeycomb.io").replace(/\/$/, "");
  const headers = { "X-Honeycomb-Team": key, "content-type": "application/json" };
  const seconds = Math.min(7 * 86400, Math.round((w.end.getTime() - w.start.getTime()) / 1000));
  const start = new Date(w.end.getTime() - seconds * 1000);
  const ds = encodeURIComponent(cfg.dataset);
  const run = async (errorsOnly: boolean) => {
    const spec = { calculations: [{ op: "COUNT" }], breakdowns: [a.file, a.function], time_range: seconds, filters: [{ column: a.function, op: "exists" }, ...(errorsOnly ? [{ column: "error", op: "=", value: true }] : [])], filter_combination: "AND", limit: 1000 };
    const q = (await call("Honeycomb", f, `${base}/1/queries/${ds}`, { method: "POST", headers, body: JSON.stringify(spec) })) as { id?: string };
    if (!q.id) throw new SourceError("Honeycomb: creating the query returned no id.");
    let r = (await call("Honeycomb", f, `${base}/1/query_results/${ds}`, { method: "POST", headers, body: JSON.stringify({ query_id: q.id, disable_series: true, limit: 10000 }) })) as { id?: string; complete?: boolean; data?: { results?: { data?: Record<string, unknown> }[] } };
    for (let i = 0; !r.complete && i < 20; i++) {
      await sleep(500);
      r = (await call("Honeycomb", f, `${base}/1/query_results/${ds}/${r.id}`, { headers })) as typeof r;
    }
    if (!r.complete) throw new SourceError("Honeycomb: the query didn't finish in 10 seconds.");
    return (r.data?.results ?? []).map((x) => ({ file: String(x.data?.[a.file] ?? ""), fn: String(x.data?.[a.function] ?? ""), n: Number(x.data?.COUNT ?? 0) }));
  };
  const calls = await run(false);
  const errors = await run(true);
  return merge([...calls.map((c) => ({ file: c.file, fn: c.fn, calls: c.n })), ...errors.map((c) => ({ file: c.file, fn: c.fn, errors: c.n }))], { start, end: w.end }, "honeycomb");
}
