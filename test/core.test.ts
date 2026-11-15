import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchDatadog, fetchHoneycomb, fetchTempo } from "../src/backends.js";
import { parseConfig } from "../src/config.js";
import { buildFacts, UNOBSERVED_CAVEAT } from "../src/facts.js";
import { cleanPath, decodeMappings, functionCandidates, mapFile, mapObservation, originalPosition, repoIndex } from "../src/map.js";
import { parseCsv, parseImport } from "../src/observations.js";
import { culpritFrame } from "../src/sentry.js";
import { extractSymbols } from "../src/symbols.js";
import { SERVICE, SPANS_CSV } from "./fixtures/service.js";

const repo = repoIndex("/r", Object.keys(SERVICE), (f) => SERVICE[f]!);

test("A1: the import format is validated; malformed rows are reported with row numbers, never dropped silently", () => {
  const r = parseImport(SPANS_CSV, "spans.csv");
  assert.equal(r.rows.length, 9);
  assert.deepEqual(r.errors, [
    { row: 10, message: "function is required" },
    { row: 11, message: 'calls must be a whole number ≥ 0 (got "ten")' },
    { row: 12, message: "errors (9) can't exceed calls (5)" },
  ]);
  assert.deepEqual(r.rows[0], { file: "/app/src/billing/charge.ts", function: "chargeCard", calls: 580000000, errors: 1218000, p50ms: 42, p95ms: 180, windowStart: "2026-11-01T00:00:00.000Z", windowEnd: "2026-11-15T00:00:00.000Z", release: "v1.0.0", source: "span-import" });
  const json = parseImport(JSON.stringify({ rows: [{ file: "a.ts", function: "f", calls: 1, windowStart: "2026-11-01", windowEnd: "2026-11-02" }, { file: "a.ts", function: "g", calls: 1, windowStart: "2026-11-02", windowEnd: "2026-11-01" }, "nope", { file: "a.ts", function: "h", windowStart: "2026-11-01", windowEnd: "2026-11-02", colour: 1 }] }), "x.json");
  assert.equal(json.rows.length, 1);
  assert.deepEqual(json.errors.map((e) => [e.row, e.message]), [[2, "windowStart must be before windowEnd"], [3, "each row must be an object"], [4, 'unknown column "colour"; needs calls or errors (or both)']]);
  assert.throws(() => parseImport("file,calls\na,1\n", "bad.csv"), /header is missing function, windowStart, windowEnd/);
  assert.throws(() => parseImport("[1,", "bad.json"), /isn't valid JSON/);
  assert.deepEqual(parseCsv('a,"b ""q"", c",d\r\n1,2,3\n'), [["a", 'b "q", c', "d"], ["1", "2", "3"]]);
});

test("symbols: functions, methods, arrow functions and line ranges in TypeScript, Python, Go, Rust and Java", () => {
  const names = (f: string) => repo.symbols(f).map((s) => `${s.qualified}:${s.start}-${s.end}`);
  assert.deepEqual(names("src/billing/charge.ts"), ["chargeCard:3-7", "refund:9-11", "formatAmount:13-13", "Invoices.render:18-23", "Invoices.legacyExport:25-28"]);
  assert.deepEqual(names("worker/jobs.py"), ["Reconciler.run:5-7", "Reconciler.reconcile:9-12", "monthly_report:15-16"]);
  assert.deepEqual(names("gateway/handler.go"), ["Server.ServeCharge:7-9", "Ping:11-13"]);
  const rust = extractSymbols("src/lib.rs", `pub struct S;\nimpl S {\n    pub fn new() -> Self {\n        S\n    }\n    fn helper(&self, x: &'a str) {}\n}\npub async fn top() {\n    let s = "}";\n}\n`);
  assert.deepEqual(rust.map((s) => `${s.qualified}:${s.start}-${s.end}`), ["S.new:3-5", "S.helper:6-6", "top:8-10"]);
  const java = extractSymbols("A.java", `public class Charges {\n    public String charge(String c) {\n        if (c == null) {\n            return "";\n        }\n        return c;\n    }\n}\n`);
  assert.deepEqual(java.map((s) => `${s.qualified}:${s.start}-${s.end}`), ["Charges.charge:2-7"]);
});

test("paths: URL schemes and bundler prefixes stripped, suffix matching, path rules, ambiguity reported", () => {
  assert.equal(cleanPath("webpack:///./src/a.ts?abc"), "src/a.ts");
  assert.equal(cleanPath("app:///src/a.js"), "/src/a.js");
  assert.equal(cleanPath("C:\\build\\src\\a.ts"), "C:/build/src/a.ts");
  assert.deepEqual(mapFile("/app/src/billing/charge.ts", repo), { file: "src/billing/charge.ts" });
  assert.deepEqual(mapFile("/srv/worker/jobs.py", repo), { file: "worker/jobs.py" });
  assert.deepEqual(mapFile("/deploy/x/charge.ts", repo, [{ from: "/deploy/x/", to: "src/billing/" }]), { file: "src/billing/charge.ts" });
  const dup = repoIndex("/r", ["a/index.ts", "b/index.ts"], () => "");
  assert.match(mapFile("/app/index.ts", dup).reason!, /ambiguous: 2 files end with index\.ts/);
  assert.match(mapFile("/app/vendor/lib.js", repo).reason!, /not in the repository/);
});

test("function names from every runtime map to the right symbol", () => {
  const cases: [string, { owner?: string; name?: string }][] = [
    ["chargeCard", { name: "chargeCard" }],
    ["async chargeCard", { name: "chargeCard" }],
    ["Invoices.render", { owner: "Invoices", name: "render" }],
    ["exports.refund", { name: "refund" }],
    ["chargeCard [as charge]", { name: "chargeCard" }],
    ["Object.<anonymous>", {}],
    ["jobs.Reconciler.reconcile", { owner: "Reconciler", name: "reconcile" }],
    ["billing.charge_card", { name: "charge_card" }],
    ["github.com/acme/svc/gateway.(*Server).ServeCharge", { owner: "Server", name: "ServeCharge" }],
    ["github.com/acme/svc/gateway.Ping.func1", { name: "Ping" }],
    ["svc::billing::Charges::charge", { owner: "Charges", name: "charge" }],
    ["<svc::Charges as svc::Pay>::charge", { owner: "Charges", name: "charge" }],
    ["com.acme.billing.ChargeService.charge", { owner: "ChargeService", name: "charge" }],
    ["GuzzleHttp\\Client::transfer", { owner: "Client", name: "transfer" }],
  ];
  for (const [input, want] of cases) assert.deepEqual(functionCandidates(input), want, input);
  const base = { windowStart: "2026-11-01T00:00:00Z", windowEnd: "2026-11-15T00:00:00Z", source: "sentry" as const };
  assert.equal(mapObservation({ ...base, file: "/app/src/billing/charge.ts", function: "Object.<anonymous>", line: 20 }, repo).symbol?.qualified, "Invoices.render", "anonymous frames map by line");
  assert.match(mapObservation({ ...base, file: "/app/src/billing/charge.ts", function: "oldName" }, repo).reason!, /function oldName not found in src\/billing\/charge\.ts \(renamed or moved/);
  assert.equal(mapObservation({ ...base, file: "jobs", function: "monthly_report" }, repoIndex("/r", ["jobs.py"], () => SERVICE["worker/jobs.py"]!)).symbol?.name, "monthly_report", "a Python module name works as a path");
});

test("source maps: VLQ mappings decode and locate the original line", () => {
  // Generated line 1 → source 0 line 1; line 2 → line 3; line 3 → line 4, with a second segment at column 10 → line 9.
  const lines = decodeMappings("AAAA;AAEA;AACA,UAKA");
  assert.deepEqual(lines, [[[0, 0, 0, 0]], [[0, 0, 2, 0]], [[0, 0, 3, 0], [10, 0, 8, 0]]]);
  const map = { sources: ["src/billing/charge.ts"], lines };
  assert.deepEqual(originalPosition(map, 2, 1), { source: "src/billing/charge.ts", line: 3 });
  assert.deepEqual(originalPosition(map, 3, 15), { source: "src/billing/charge.ts", line: 9 });
});

test("labels: hot, error-prone, unobserved only in traced files, guidance always present", () => {
  const { rows } = parseImport(SPANS_CSV, "spans.csv");
  const mapped = rows.map((o) => mapObservation(o, repo));
  const { facts } = buildFacts(mapped, repo, { thresholds: { hotTopShare: 0.05, hotPerMinute: 1000, errorRate: 0.01, errorsPerDay: 100 }, drift: (release) => ({ release }) });
  const f = (id: string) => facts.get(id)!;
  assert.deepEqual(f("src/billing/charge.ts#chargeCard").labels, ["hot", "error-prone"]);
  assert.ok(Math.abs(f("src/billing/charge.ts#chargeCard").calls!.perMinute - 580000000 / 20160) < 1e-6);
  assert.equal(f("src/billing/charge.ts#chargeCard").errors!.rate, 0.0021);
  assert.match(f("src/billing/charge.ts#chargeCard").guidance, /^Hot path \(about 28,770 calls\/min\)\. Keep behavior identical/);
  assert.deepEqual(f("worker/jobs.py#Reconciler.reconcile").labels, ["error-prone"]);
  assert.deepEqual(f("src/billing/charge.ts#refund").labels, []);
  assert.deepEqual(f("src/billing/charge.ts#Invoices.legacyExport").labels, ["unobserved"]);
  assert.ok(f("src/billing/charge.ts#Invoices.legacyExport").guidance.includes(UNOBSERVED_CAVEAT));
  assert.deepEqual(f("gateway/handler.go#Ping").labels, ["unobserved"]);
  assert.equal(facts.get("src/billing/provider.ts#retryPolicy"), undefined, "an untraced file says nothing, not 'unobserved'");
  assert.deepEqual(f("src/billing/charge.ts#chargeCard").latency, { p50ms: 42, p95ms: 180 });
});

test("Sentry: the error is attributed to the innermost in-app frame of the last exception", () => {
  const ev = { entries: [{ type: "exception", data: { values: [{ stacktrace: { frames: [{ function: "outer", inApp: true }, { function: "lib", inApp: false }] } }, { stacktrace: { frames: [{ function: "a", inApp: true }, { function: "b", inApp: true }, { function: "c", inApp: false }] } }] } }] };
  assert.equal(culpritFrame(ev)?.function, "b");
  assert.equal(culpritFrame({ entries: [{ type: "exception", data: { values: [{ stacktrace: { frames: [{ function: "only", inApp: false }] } }] } }] })?.function, "only");
  assert.equal(culpritFrame({ entries: [] }), undefined);
});

const W = { start: new Date("2026-11-01T00:00:00Z"), end: new Date("2026-11-08T00:00:00Z") };

function fakeFetch(handler: (url: string, init: RequestInit) => unknown) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    const body = handler(String(url), init);
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { f, calls };
}

test("Tempo, Datadog and Honeycomb: read-only queries grouped by the OTel code attributes", async () => {
  const tempo = fakeFetch((url) => {
    const q = new URL(url).searchParams.get("q")!;
    const errors = q.includes("status = error");
    return { series: [{ labels: [{ key: "span.code.file.path", value: { stringValue: "/app/src/api/routes.ts" } }, { key: "span.code.function.name", value: { stringValue: "handleCharge" } }], samples: [{ timestampMs: "1", value: errors ? 3 : 1000 }, { timestampMs: "2", value: errors ? 2 : 500 }] }] };
  });
  const t = await fetchTempo({ url: "https://tempo.example", tokenEnv: "TEMPO_TOKEN" }, { TEMPO_TOKEN: "u:p" }, W, tempo.f);
  assert.deepEqual(t.map((o) => [o.file, o.function, o.calls, o.errors, o.source]), [["/app/src/api/routes.ts", "handleCharge", 1500, 5, "tempo"]]);
  assert.match(tempo.calls[0]!.url, /\/api\/metrics\/query_range\?q=%7B\+span\.code\.function\.name\+%21%3D\+nil\+%7D\+%7C\+count_over_time%28%29\+by/);
  assert.equal((tempo.calls[0]!.init.headers as Record<string, string>).authorization, `Basic ${Buffer.from("u:p").toString("base64")}`);
  assert.ok(tempo.calls.every((c) => (c.init.method ?? "GET") === "GET"));

  const dd = fakeFetch((_u, init) => {
    const q = JSON.parse(String(init.body)).data.attributes.filter.query as string;
    return { data: [{ type: "bucket", attributes: { by: { "@code.file.path": "src/billing/charge.ts", "@code.function.name": "chargeCard" }, compute: { c0: q.includes("status:error") ? 7 : 700 } } }] };
  });
  const d = await fetchDatadog({ apiKeyEnv: "DD_API", appKeyEnv: "DD_APP", service: "billing" }, { DD_API: "a", DD_APP: "b" }, W, dd.f);
  assert.deepEqual(d.map((o) => [o.function, o.calls, o.errors]), [["chargeCard", 700, 7]]);
  const body = JSON.parse(String(dd.calls[0]!.init.body));
  assert.equal(dd.calls[0]!.url, "https://api.datadoghq.com/api/v2/spans/analytics/aggregate");
  assert.equal(body.data.type, "aggregate_request");
  assert.deepEqual(body.data.attributes.group_by.map((g: { facet: string }) => g.facet), ["@code.file.path", "@code.function.name"]);
  assert.equal(body.data.attributes.filter.query, "service:billing @code.function.name:*");
  assert.equal((dd.calls[0]!.init.headers as Record<string, string>)["DD-API-KEY"], "a");

  let polls = 0;
  const hc = fakeFetch((url, init) => {
    if (url.endsWith("/1/queries/prod")) return { id: JSON.parse(String(init.body)).filters.length > 1 ? "qe" : "qc" };
    if (url.endsWith("/1/query_results/prod")) return { id: `r-${JSON.parse(String(init.body)).query_id}`, complete: false };
    polls++;
    const errors = url.endsWith("r-qe");
    return { complete: true, data: { results: [{ data: { "code.file.path": "worker/jobs.py", "code.function.name": "reconcile", COUNT: errors ? 30 : 900 } }] } };
  });
  const h = await fetchHoneycomb({ dataset: "prod", keyEnv: "HC_KEY" }, { HC_KEY: "k" }, { start: new Date("2026-10-01T00:00:00Z"), end: W.end }, hc.f, async () => {});
  assert.deepEqual(h.map((o) => [o.function, o.calls, o.errors]), [["reconcile", 900, 30]]);
  assert.equal(polls, 2);
  assert.equal(JSON.parse(String(hc.calls[0]!.init.body)).time_range, 7 * 86400, "Honeycomb queries are capped at 7 days");
  assert.equal(h[0]!.windowStart, "2026-11-01T00:00:00.000Z");
  await assert.rejects(fetchTempo({ url: "https://t", tokenEnv: "MISSING" }, {}, W, tempo.f), /Tempo: set MISSING/);
});

test("prodtruth.json is validated, and token settings must be variable names", () => {
  const c = parseConfig(JSON.stringify({ import: "spans.csv", sentry: { org: "acme", project: "api" }, thresholds: { hotPerMinute: 500 } }));
  assert.equal(c.sentry?.tokenEnv, "SENTRY_AUTH_TOKEN");
  assert.equal(c.thresholds.hotPerMinute, 500);
  assert.equal(c.cacheTtlSeconds, 3600);
  assert.throws(() => parseConfig(JSON.stringify({ import: "a.csv", sentry: { org: "a", project: "b", tokenEnv: "sntrys_abc123.secret-value" } })), /NAME of an environment variable/);
  assert.throws(() => parseConfig(JSON.stringify({ import: "a.csv", colour: 1 })), /unknown setting "colour"/);
  assert.throws(() => parseConfig(JSON.stringify({})), /no telemetry source/);
  assert.throws(() => parseConfig(JSON.stringify({ import: "a.csv", datadog: { site: "datadoghq.eu" } })), /datadog needs tokenEnv, or apiKeyEnv and appKeyEnv/);
});

test("regressions found on real code in Phase 0 (click, cobra, promptdiff, ctxbloat)", () => {
  // Multi-line Python signature closing at the def's indentation; docstrings with indented lines; @overload stubs.
  const py = `class Editor:
    """Edits.

    More text.
    """

    def __init__(
        self,
        editor=None,
    ) -> None:
        self.editor = editor
        self.env = None

    def edit(self):
        return 1


@t.overload
def get(silent: t.Literal[False] = False) -> Context: ...


@t.overload
def get(silent: bool = ...) -> Context | None: ...


def get(silent=False):
    try:
        return 1
    except IndexError:
        return None
`;
  const ps = extractSymbols("a.py", py).map((s) => `${s.qualified}:${s.start}-${s.end}`);
  assert.deepEqual(ps, ["Editor.__init__:7-12", "Editor.edit:14-15", "get:19-19", "get:23-23", "get:26-30"]);
  const pr = repoIndex("/r", ["a.py"], () => py);
  const base = { windowStart: "2026-11-01T00:00:00Z", windowEnd: "2026-11-15T00:00:00Z", source: "span-import" as const, calls: 1 };
  assert.equal(mapObservation({ ...base, file: "/app/a.py", function: "get" }, pr).symbol?.start, 26, "the definition that runs, not an overload stub");
  assert.equal(mapObservation({ ...base, file: "/app/a.py", function: "get", line: 28 }, pr).symbol?.start, 26);
  // A quote inside a regex literal and nested template literals don't swallow the rest of the file.
  const ts = 'const esc = (s: string) => s.replace(/"/g, "&quot;");\nconst html = (xs: string[]) => `<ul>${xs.map((x) => `<li>${x}</li>`).join("")}</ul>`;\nexport function after() {\n  return 1;\n}\n';
  assert.deepEqual(extractSymbols("a.ts", ts).map((s) => s.name), ["esc", "html", "after"]);
  // Methods with object-literal return types.
  const cls = "export class Store {\n  save(s: string): { replaced: boolean; identical: boolean } {\n    return { replaced: false, identical: true };\n  }\n}\n";
  assert.deepEqual(extractSymbols("s.ts", cls).map((s) => `${s.qualified}:${s.start}-${s.end}`), ["Store.save:2-4"]);
  // Go: a package function and a method with the same name; a bare name is the package function.
  const go = "package cobra\n\nfunc (c *Command) MarkFlagRequired(name string) error {\n\treturn nil\n}\n\nfunc MarkFlagRequired(flags *FlagSet, name string) error {\n\treturn nil\n}\n";
  const gr = repoIndex("/r", ["shell.go"], () => go);
  assert.equal(mapObservation({ ...base, file: "/build/shell.go", function: "github.com/spf13/cobra.MarkFlagRequired" }, gr).symbol?.start, 7);
  assert.equal(mapObservation({ ...base, file: "/build/shell.go", function: "github.com/spf13/cobra.(*Command).MarkFlagRequired" }, gr).symbol?.start, 3);
});
