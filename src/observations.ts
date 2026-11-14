/** Observations: per-function telemetry from any source, before it's mapped to the current code. */

export type Source = "span-import" | "sentry" | "tempo" | "honeycomb" | "datadog";

export interface Issue {
  title: string;
  url?: string;
  count: number;
}

export interface Observation {
  /** File path as the telemetry reports it (deployed path, URL, module path). */
  file: string;
  /** Function name as reported (may be qualified: "Billing.charge", "pkg.(*T).Run"). */
  function: string;
  /** Line number from a stack frame, when known; helps map renamed or anonymous functions. */
  line?: number;
  /** Column from a stack frame; with a source map it locates code in bundled JavaScript. */
  column?: number;
  calls?: number;
  errors?: number;
  p50ms?: number;
  p95ms?: number;
  windowStart: string;
  windowEnd: string;
  release?: string;
  service?: string;
  source: Source;
  issues?: Issue[];
}

export interface RowError {
  /** 1-based row in the file (CSV: the line number, counting the header as 1). */
  row: number;
  message: string;
}

export class SourceError extends Error {}

/** The documented import columns. */
export const IMPORT_FIELDS = ["file", "function", "calls", "errors", "p50ms", "p95ms", "windowStart", "windowEnd", "release", "service", "line"] as const;

/** RFC 4180 CSV: quoted fields, doubled quotes, CRLF or LF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') (field += '"'), i++;
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") row.push(field), (field = "");
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) row.push(field), rows.push(row);
  return rows;
}

const isoDate = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(v) && !Number.isNaN(Date.parse(v));

/** Validates one row of the import format; returns the observation or the reasons it's rejected. */
export function validateRow(raw: Record<string, unknown>): Observation | string[] {
  const problems: string[] = [];
  const num = (k: string, integer: boolean) => {
    const v = raw[k];
    if (v === undefined || v === null || v === "") return undefined;
    const n = typeof v === "number" ? v : Number(v);
    if (!Number.isFinite(n) || n < 0 || (integer && !Number.isInteger(n))) {
      problems.push(`${k} must be a ${integer ? "whole " : ""}number ≥ 0 (got ${JSON.stringify(v)})`);
      return undefined;
    }
    return n;
  };
  const str = (k: string) => {
    const v = raw[k];
    if (v === undefined || v === null || v === "") return undefined;
    if (typeof v !== "string") problems.push(`${k} must be text`);
    return typeof v === "string" ? v.trim() : undefined;
  };
  for (const k of Object.keys(raw)) if (!(IMPORT_FIELDS as readonly string[]).includes(k)) problems.push(`unknown column "${k}"`);
  const file = str("file");
  const fn = str("function");
  if (!file) problems.push("file is required");
  if (!fn) problems.push("function is required");
  const calls = num("calls", true);
  const errors = num("errors", true);
  const p50ms = num("p50ms", false);
  const p95ms = num("p95ms", false);
  const line = num("line", true);
  if (calls === undefined && errors === undefined) problems.push("needs calls or errors (or both)");
  if (calls !== undefined && errors !== undefined && errors > calls) problems.push(`errors (${errors}) can't exceed calls (${calls})`);
  if (p50ms !== undefined && p95ms !== undefined && p50ms > p95ms) problems.push("p50ms can't exceed p95ms");
  const ws = raw.windowStart;
  const we = raw.windowEnd;
  if (!isoDate(ws)) problems.push("windowStart must be an ISO date (2026-11-01 or 2026-11-01T00:00:00Z)");
  if (!isoDate(we)) problems.push("windowEnd must be an ISO date");
  if (isoDate(ws) && isoDate(we) && Date.parse(ws as string) >= Date.parse(we as string)) problems.push("windowStart must be before windowEnd");
  const release = str("release");
  const service = str("service");
  if (problems.length) return problems;
  return {
    file: file!,
    function: fn!,
    ...(line !== undefined ? { line } : {}),
    ...(calls !== undefined ? { calls } : {}),
    ...(errors !== undefined ? { errors } : {}),
    ...(p50ms !== undefined ? { p50ms } : {}),
    ...(p95ms !== undefined ? { p95ms } : {}),
    windowStart: new Date(ws as string).toISOString(),
    windowEnd: new Date(we as string).toISOString(),
    ...(release ? { release } : {}),
    ...(service ? { service } : {}),
    source: "span-import",
  };
}

/** Parses an import file (JSON array, {"rows": [...]}, or CSV with a header). Bad rows are returned, never dropped silently. */
export function parseImport(text: string, name: string): { rows: Observation[]; errors: RowError[] } {
  const rows: Observation[] = [];
  const errors: RowError[] = [];
  let records: { row: number; data: Record<string, unknown> }[];
  const trimmed = text.trimStart();
  if (name.endsWith(".json") || trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new SourceError(`${name} isn't valid JSON: ${(err as Error).message}`);
    }
    const list = Array.isArray(parsed) ? parsed : (parsed as { rows?: unknown }).rows;
    if (!Array.isArray(list)) throw new SourceError(`${name} must be a JSON array of rows, or {"rows": [...]}.`);
    records = list.map((d, i) => ({ row: i + 1, data: typeof d === "object" && d !== null && !Array.isArray(d) ? (d as Record<string, unknown>) : { __invalid: d } }));
  } else {
    const table = parseCsv(text).filter((r) => r.some((c) => c.trim() !== ""));
    if (!table.length) return { rows, errors };
    const header = table[0]!.map((h) => h.trim());
    const missing = ["file", "function", "windowStart", "windowEnd"].filter((h) => !header.includes(h));
    if (missing.length) throw new SourceError(`${name}: the header is missing ${missing.join(", ")}. Columns: ${IMPORT_FIELDS.join(", ")}.`);
    records = table.slice(1).map((cells, i) => {
      const data: Record<string, unknown> = {};
      if (cells.length !== header.length) data.__cells = `${cells.length} cells for ${header.length} columns`;
      header.forEach((h, j) => (data[h] = cells[j]));
      return { row: i + 2, data };
    });
  }
  for (const { row, data } of records) {
    if ("__invalid" in data) {
      errors.push({ row, message: "each row must be an object" });
      continue;
    }
    if ("__cells" in data) {
      errors.push({ row, message: String(data.__cells) });
      continue;
    }
    const r = validateRow(data);
    if (Array.isArray(r)) errors.push({ row, message: r.join("; ") });
    else rows.push(r);
  }
  return { rows, errors };
}
