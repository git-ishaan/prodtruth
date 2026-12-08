/** Observations: per-function telemetry from any source, before it's mapped to the current code. */

export type Source = "span-import" | "otlp-file" | "sentry" | "tempo" | "honeycomb" | "datadog";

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

type OtlpValue = { stringValue?: string; intValue?: string | number; doubleValue?: number; boolValue?: boolean };
type OtlpAttr = { key: string; value?: OtlpValue };
interface OtlpSpan {
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  status?: { code?: number | string };
  attributes?: OtlpAttr[];
}
interface OtlpRequest {
  resourceSpans?: { resource?: { attributes?: OtlpAttr[] }; scopeSpans?: { spans?: OtlpSpan[] }[]; instrumentationLibrarySpans?: { spans?: OtlpSpan[] }[] }[];
}

/** Whether a file is OpenTelemetry Collector file-exporter output (one ExportTraceServiceRequest JSON per line). */
export function isOtlp(text: string, name: string): boolean {
  if (/\.otlp\.jsonl?$/.test(name)) return true;
  const first = text.trimStart().slice(0, 200);
  return first.startsWith("{") && first.includes('"resourceSpans"');
}

/**
 * SF3: OpenTelemetry Collector file exporter output → one observation per function (per service and release), from
 * spans carrying the code attributes (code.function.name / code.function, code.file.path / code.filepath, code.line.number).
 * Calls are span counts, errors are spans with status ERROR, latency is p50/p95 of span durations. The window covers
 * every span in the file. Spans without code attributes are counted, not mapped.
 */
export function parseOtlp(text: string, name: string): { rows: Observation[]; errors: RowError[]; skipped: number } {
  const errors: RowError[] = [];
  const groups = new Map<string, { file: string; function: string; line?: number; service?: string; release?: string; calls: number; errors: number; ms: number[] }>();
  let skipped = 0;
  let start = Infinity;
  let end = -Infinity;
  const val = (v: OtlpValue | undefined) => (v?.stringValue ?? (v?.intValue !== undefined ? String(v.intValue) : v?.doubleValue !== undefined ? String(v.doubleValue) : undefined));
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    let req: OtlpRequest;
    try {
      req = JSON.parse(line) as OtlpRequest;
    } catch (err) {
      errors.push({ row: i + 1, message: `not JSON: ${(err as Error).message}` });
      return;
    }
    for (const rs of req.resourceSpans ?? []) {
      const res = new Map((rs.resource?.attributes ?? []).map((a) => [a.key, val(a.value)]));
      for (const ss of [...(rs.scopeSpans ?? []), ...(rs.instrumentationLibrarySpans ?? [])])
        for (const span of ss.spans ?? []) {
          const a = new Map((span.attributes ?? []).map((x) => [x.key, val(x.value)]));
          const ns = a.get("code.namespace");
          const fnName = a.get("code.function.name") ?? (a.get("code.function") ? `${ns ? `${ns}.` : ""}${a.get("code.function")}` : undefined);
          const file = a.get("code.file.path") ?? a.get("code.filepath") ?? (ns && !a.get("code.function.name") ? ns : undefined);
          const t0 = Number(span.startTimeUnixNano ?? 0) / 1e6;
          const t1 = Number(span.endTimeUnixNano ?? 0) / 1e6;
          if (t0 > 0 && t1 >= t0) (start = Math.min(start, t0)), (end = Math.max(end, t1));
          if (!fnName || !file) {
            skipped++;
            continue;
          }
          const service = res.get("service.name");
          const release = res.get("service.version");
          const key = [file, fnName, service, release].join("\0");
          const g = groups.get(key) ?? { file, function: fnName, ...(service ? { service } : {}), ...(release ? { release } : {}), calls: 0, errors: 0, ms: [] };
          const lineNo = Number(a.get("code.line.number") ?? a.get("code.lineno"));
          if (Number.isInteger(lineNo) && lineNo > 0) g.line ??= lineNo;
          g.calls++;
          if (span.status?.code === 2 || span.status?.code === "STATUS_CODE_ERROR") g.errors++;
          if (t0 > 0 && t1 >= t0) g.ms.push(t1 - t0);
          groups.set(key, g);
        }
    }
  });
  if (!groups.size && !skipped && !errors.length) throw new SourceError(`${name}: no spans found. Point "import" at the OpenTelemetry Collector file exporter's output.`);
  // ponytail: every duration is kept in memory to get exact percentiles; switch to a sketch if files reach millions of spans.
  const pct = (ms: number[], p: number) => Math.round(ms[Math.min(ms.length - 1, Math.floor(p * (ms.length - 1)))]! * 10) / 10;
  const windowStart = new Date(Number.isFinite(start) ? start : 0).toISOString();
  const windowEnd = new Date(Number.isFinite(end) ? Math.max(end, start + 1) : 1).toISOString();
  const rows: Observation[] = [...groups.values()].map((g) => {
    const ms = g.ms.sort((x, y) => x - y);
    return {
      file: g.file,
      function: g.function,
      ...(g.line ? { line: g.line } : {}),
      calls: g.calls,
      errors: g.errors,
      ...(ms.length ? { p50ms: pct(ms, 0.5), p95ms: pct(ms, 0.95) } : {}),
      windowStart,
      windowEnd,
      ...(g.release ? { release: g.release } : {}),
      ...(g.service ? { service: g.service } : {}),
      source: "otlp-file" as const,
    };
  });
  return { rows, errors, skipped };
}
