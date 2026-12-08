/** prodtruth.json: where telemetry comes from and how deployed paths map to the repository. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DatadogConfig, HoneycombConfig, TempoConfig } from "./backends.js";
import { DEFAULT_THRESHOLDS, type Thresholds } from "./facts.js";
import type { PathRule } from "./map.js";
import type { SentryConfig } from "./sentry.js";

export interface Config {
  /** Span-stats import files (JSON or CSV), relative to the repository root. */
  import: string[];
  sentry?: SentryConfig;
  tempo?: TempoConfig;
  datadog?: DatadogConfig;
  honeycomb?: HoneycombConfig;
  /** Window for backend queries, in days. */
  windowDays: number;
  pathMap: PathRule[];
  /** Source maps for bundled JavaScript: generated file (as telemetry reports it) → map file in the repository. */
  sourceMaps: { file: string; map: string }[];
  thresholds: Thresholds;
  cacheTtlSeconds: number;
  /** A feature-flag export (JSON) from production, relative to the repository root. */
  flags?: string;
}

export class ConfigError extends Error {}

export const CONFIG_FILE = "prodtruth.json";

const KEYS = ["$schema", "import", "sentry", "tempo", "datadog", "honeycomb", "windowDays", "pathMap", "sourceMaps", "thresholds", "cacheTtlSeconds", "flags"];

function obj(v: unknown, where: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new ConfigError(`${where} must be an object.`);
  return v as Record<string, unknown>;
}
function str(o: Record<string, unknown>, k: string, where: string, required = false): string | undefined {
  const v = o[k];
  if (v === undefined) {
    if (required) throw new ConfigError(`${where}.${k} is required.`);
    return undefined;
  }
  if (typeof v !== "string" || !v) throw new ConfigError(`${where}.${k} must be a non-empty string.`);
  return v;
}
function envName(o: Record<string, unknown>, k: string, where: string, required = false): string | undefined {
  const v = str(o, k, where, required);
  if (v && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) throw new ConfigError(`${where}.${k} is the NAME of an environment variable (like SENTRY_AUTH_TOKEN), never the token itself.`);
  return v;
}
function attrs(o: Record<string, unknown>, where: string) {
  if (o.attrs === undefined) return {};
  const a = obj(o.attrs, `${where}.attrs`);
  return { attrs: { ...(str(a, "function", `${where}.attrs`) ? { function: a.function as string } : {}), ...(str(a, "file", `${where}.attrs`) ? { file: a.file as string } : {}) } };
}

export function parseConfig(text: string, where = CONFIG_FILE): Config {
  let raw: Record<string, unknown>;
  try {
    raw = obj(JSON.parse(text), where);
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError(`${where} isn't valid JSON: ${(err as Error).message}`);
  }
  for (const k of Object.keys(raw)) if (!KEYS.includes(k)) throw new ConfigError(`${where}: unknown setting "${k}". Known: ${KEYS.slice(1).join(", ")}.`);
  const imp = raw.import === undefined ? [] : typeof raw.import === "string" ? [raw.import] : raw.import;
  if (!Array.isArray(imp) || !imp.every((x) => typeof x === "string")) throw new ConfigError(`${where}: "import" is a file path or a list of them.`);
  const c: Config = { import: imp as string[], windowDays: 14, pathMap: [], sourceMaps: [], thresholds: { ...DEFAULT_THRESHOLDS }, cacheTtlSeconds: 3600 };
  if (raw.sentry !== undefined) {
    const s = obj(raw.sentry, "sentry");
    const max = s.maxIssues;
    if (max !== undefined && !(Number.isInteger(max) && (max as number) > 0 && (max as number) <= 1000)) throw new ConfigError("sentry.maxIssues must be 1–1000.");
    c.sentry = { org: str(s, "org", "sentry", true)!, project: str(s, "project", "sentry", true)!, tokenEnv: envName(s, "tokenEnv", "sentry") ?? "SENTRY_AUTH_TOKEN", ...(str(s, "baseUrl", "sentry") ? { baseUrl: s.baseUrl as string } : {}), ...(str(s, "environment", "sentry") ? { environment: s.environment as string } : {}), ...(max ? { maxIssues: max as number } : {}) };
  }
  if (raw.tempo !== undefined) {
    const t = obj(raw.tempo, "tempo");
    c.tempo = { url: str(t, "url", "tempo", true)!, ...(envName(t, "tokenEnv", "tempo") ? { tokenEnv: t.tokenEnv as string } : {}), ...attrs(t, "tempo") };
  }
  if (raw.datadog !== undefined) {
    const d = obj(raw.datadog, "datadog");
    c.datadog = { ...(str(d, "site", "datadog") ? { site: d.site as string } : {}), ...(envName(d, "tokenEnv", "datadog") ? { tokenEnv: d.tokenEnv as string } : {}), ...(envName(d, "apiKeyEnv", "datadog") ? { apiKeyEnv: d.apiKeyEnv as string } : {}), ...(envName(d, "appKeyEnv", "datadog") ? { appKeyEnv: d.appKeyEnv as string } : {}), ...(str(d, "service", "datadog") ? { service: d.service as string } : {}), ...attrs(d, "datadog") };
    if (!c.datadog.tokenEnv && !(c.datadog.apiKeyEnv && c.datadog.appKeyEnv)) throw new ConfigError("datadog needs tokenEnv, or apiKeyEnv and appKeyEnv.");
  }
  if (raw.honeycomb !== undefined) {
    const h = obj(raw.honeycomb, "honeycomb");
    c.honeycomb = { dataset: str(h, "dataset", "honeycomb", true)!, keyEnv: envName(h, "keyEnv", "honeycomb", true)!, ...(str(h, "url", "honeycomb") ? { url: h.url as string } : {}), ...attrs(h, "honeycomb") };
  }
  if (raw.windowDays !== undefined) {
    if (!Number.isInteger(raw.windowDays) || (raw.windowDays as number) < 1 || (raw.windowDays as number) > 90) throw new ConfigError("windowDays must be 1–90.");
    c.windowDays = raw.windowDays as number;
  }
  if (raw.pathMap !== undefined) {
    if (!Array.isArray(raw.pathMap)) throw new ConfigError('pathMap is a list of {"from": "/app/", "to": ""}.');
    c.pathMap = raw.pathMap.map((r, i) => {
      const o = obj(r, `pathMap[${i}]`);
      if (typeof o.from !== "string" || !o.from || typeof o.to !== "string") throw new ConfigError(`pathMap[${i}] needs "from" (non-empty) and "to".`);
      return { from: o.from, to: o.to };
    });
  }
  if (raw.sourceMaps !== undefined) {
    if (!Array.isArray(raw.sourceMaps)) throw new ConfigError('sourceMaps is a list of {"file": "static/js/main.js", "map": "build/main.js.map"}.');
    c.sourceMaps = raw.sourceMaps.map((r, i) => {
      const o = obj(r, `sourceMaps[${i}]`);
      return { file: str(o, "file", `sourceMaps[${i}]`, true)!, map: str(o, "map", `sourceMaps[${i}]`, true)! };
    });
  }
  if (raw.thresholds !== undefined) {
    const t = obj(raw.thresholds, "thresholds");
    for (const [k, v] of Object.entries(t)) {
      if (!(k in DEFAULT_THRESHOLDS)) throw new ConfigError(`thresholds: unknown "${k}". Known: ${Object.keys(DEFAULT_THRESHOLDS).join(", ")}.`);
      if (typeof v !== "number" || v < 0) throw new ConfigError(`thresholds.${k} must be a number ≥ 0.`);
      (c.thresholds as unknown as Record<string, number>)[k] = v;
    }
  }
  if (raw.cacheTtlSeconds !== undefined) {
    if (!Number.isInteger(raw.cacheTtlSeconds) || (raw.cacheTtlSeconds as number) < 0) throw new ConfigError("cacheTtlSeconds must be a whole number ≥ 0.");
    c.cacheTtlSeconds = raw.cacheTtlSeconds as number;
  }
  if (raw.flags !== undefined) {
    if (typeof raw.flags !== "string" || !raw.flags) throw new ConfigError('flags is the path of a feature-flag export, like "flags/production.json".');
    c.flags = raw.flags;
  }
  if (!c.import.length && !c.sentry && !c.tempo && !c.datadog && !c.honeycomb) throw new ConfigError(`${where} has no telemetry source. Add "import" (a span-stats file) or a backend (sentry, tempo, datadog, honeycomb).`);
  return c;
}

export function loadConfig(root: string): Config {
  const path = join(root, CONFIG_FILE);
  if (!existsSync(path)) throw new ConfigError(`No ${CONFIG_FILE} in ${root}. Run prodtruth init.`);
  return parseConfig(readFileSync(path, "utf8"), CONFIG_FILE);
}

export const INIT_CONFIG = (opts: { importPath?: string; sentryOrg?: string; sentryProject?: string }) =>
  `${JSON.stringify(
    {
      import: [opts.importPath ?? "telemetry/spans.csv"],
      ...(opts.sentryOrg && opts.sentryProject ? { sentry: { org: opts.sentryOrg, project: opts.sentryProject, tokenEnv: "SENTRY_AUTH_TOKEN" } } : {}),
      windowDays: 14,
      pathMap: [{ from: "/app/", to: "" }],
      thresholds: DEFAULT_THRESHOLDS,
      cacheTtlSeconds: 3600,
    },
    null,
    2,
  )}\n`;
