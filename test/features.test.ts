import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Cache } from "../src/cache.js";
import { loader, main } from "../src/cli.js";
import { renderAnnotations } from "../src/comment.js";
import { loadConfig } from "../src/config.js";
import { createDemo, DEMO_NOW } from "../src/demo.js";
import { prImpact } from "../src/engine.js";
import { parseFlags } from "../src/flags.js";
import { renderHeatmap } from "../src/heatmap.js";
import { handleHook, installHook } from "../src/hook.js";
import { createServer } from "../src/mcp.js";
import { isOtlp, parseOtlp } from "../src/observations.js";
import { prune, renderPrune } from "../src/prune.js";
import { parseSchedules } from "../src/scheduled.js";
import { scrub } from "../src/scrub.js";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
/** git with an identity, since CI runners have none configured. */
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir });

async function cli(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}, stdin?: string) {
  let stdout = "";
  let stderr = "";
  const code = await main(args, { stdout: (s) => (stdout += `${s}\n`), stderr: (s) => (stderr += `${s}\n`), env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: process.env.HOME, PRODTRUTH_CACHE_DIR: tmp("prodtruth-cache-"), ...env }, cwd, isTTY: false, now: () => DEMO_NOW, ...(stdin !== undefined ? { stdin: async () => stdin } : {}) });
  return { code, stdout, stderr };
}

function demo() {
  const dir = join(tmp("prodtruth-demo-"), "repo");
  createDemo(dir);
  return dir;
}

async function loaded(dir: string) {
  const l = loader(dir, loadConfig(dir), { PRODTRUTH_CACHE_DIR: tmp("prodtruth-cache-") }, () => DEMO_NOW);
  return { l, data: await l.load(true) };
}

test("SF1: personal data and secrets are scrubbed from error titles", () => {
  assert.equal(scrub("ValueError: no account for alice@example.com"), "ValueError: no account for [email]");
  assert.equal(scrub("card 4242 4242 4242 4242 declined"), "card [number] declined");
  assert.equal(scrub("401 for Bearer abcdefghijklmnop1234"), "401 for Bearer [secret]");
  assert.equal(scrub("bad key pk_test_ABCDEFGHIJKLMNOPQRSTUVWX"), "bad key [secret]");
  assert.equal(scrub("token=hunter22 rejected"), "token=[secret] rejected");
  assert.equal(scrub("user 9f8e7d6c-1234-4abc-9def-001122334455 from 10.0.0.12"), "user [id] from [ip]");
  assert.equal(scrub("order 12345678 failed"), "order [number] failed");
  assert.equal(scrub("call +1 415 555 0100"), "call [phone]");
  // Ordinary error text stays readable.
  assert.equal(scrub("Invalid token provided after 30s (attempt 3)"), "Invalid token provided after 30s (attempt 3)");
  assert.equal(scrub("TypeError: Cannot read properties of undefined (reading 'id')"), "TypeError: Cannot read properties of undefined (reading 'id')");
});

test("SF3: OpenTelemetry Collector file output becomes per-function calls, errors and latency", () => {
  const span = (fn: string, file: string, ms: number, error = false, extra: object[] = []) => ({
    startTimeUnixNano: String(1_764_000_000_000_000_000 + Math.round(Math.random() * 1e9)),
    endTimeUnixNano: "",
    status: error ? { code: 2 } : {},
    attributes: [{ key: "code.function.name", value: { stringValue: fn } }, { key: "code.file.path", value: { stringValue: file } }, ...extra],
    _ms: ms,
  });
  const fix = (s: ReturnType<typeof span>) => {
    const { _ms, ...rest } = s;
    return { ...rest, endTimeUnixNano: String(BigInt(rest.startTimeUnixNano) + BigInt(Math.round(_ms * 1e6))) };
  };
  const spans = [...Array.from({ length: 19 }, (_, i) => span("chargeCard", "/app/src/billing/charge.ts", 10 + i)), span("chargeCard", "/app/src/billing/charge.ts", 500, true), span("legacy", "/app/x.py", 3, false, [{ key: "code.line.number", value: { intValue: "7" } }])].map(fix);
  const line1 = JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "api" } }, { key: "service.version", value: { stringValue: "v1.0.0" } }] }, scopeSpans: [{ spans: spans.slice(0, 15) }] }] });
  const line2 = JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: "service.name", value: { stringValue: "api" } }, { key: "service.version", value: { stringValue: "v1.0.0" } }] }, scopeSpans: [{ spans: [...spans.slice(15), { name: "GET /", startTimeUnixNano: spans[0]!.startTimeUnixNano, endTimeUnixNano: spans[0]!.endTimeUnixNano, attributes: [] }] }] }] });
  const text = `${line1}\n${line2}\n{broken\n`;
  assert.ok(isOtlp(text, "traces.json"));
  assert.ok(!isOtlp("file,function\n", "spans.csv"));
  const r = parseOtlp(text, "traces.json");
  assert.equal(r.skipped, 1, "the span without code attributes is counted, not mapped");
  assert.deepEqual(r.errors.map((e) => e.row), [3]);
  const charge = r.rows.find((x) => x.function === "chargeCard")!;
  assert.equal(charge.calls, 20);
  assert.equal(charge.errors, 1);
  assert.equal(charge.p50ms, 19);
  assert.equal(charge.p95ms, 28);
  assert.equal(charge.release, "v1.0.0");
  assert.equal(charge.service, "api");
  assert.equal(charge.source, "otlp-file");
  assert.equal(r.rows.find((x) => x.function === "legacy")!.line, 7);
});

test("SF3: an OTLP file in import is detected and mapped to code", async () => {
  const dir = demo();
  const start = Date.parse("2026-11-24T00:00:00Z") * 1e6;
  const spans = Array.from({ length: 30 }, (_, i) => ({ startTimeUnixNano: String(start + i * 6e10), endTimeUnixNano: String(start + i * 6e10 + 2e6), attributes: [{ key: "code.function", value: { stringValue: "refund" } }, { key: "code.filepath", value: { stringValue: "/app/src/billing/charge.ts" } }] }));
  writeFileSync(join(dir, "telemetry/traces.otlp.json"), `${JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans }] }] })}\n`);
  writeFileSync(join(dir, "prodtruth.json"), JSON.stringify({ import: ["telemetry/traces.otlp.json"], pathMap: [{ from: "/app/", to: "" }] }));
  git(dir, "add", "-A");
  const r = JSON.parse((await cli(["facts", "src/billing/charge.ts#refund", "--json"], dir)).stdout);
  assert.equal(r.facts[0].calls.total, 30);
  assert.deepEqual(r.facts[0].sources, ["otlp-file"]);
  assert.equal(r.facts[0].latency.p95ms, 2);
});

test("SF2: schedules are read from crontab, CronJob, GitHub Actions, Celery beat, Vercel and serverless", () => {
  assert.deepEqual(parseSchedules("ops/crontab", "# nightly\nMAILTO=ops\n0 3 * * * cd /srv && python -m worker.jobs monthly_report\n@daily node scripts/clean.js\n"), [
    { where: "ops/crontab", schedule: "0 3 * * *", text: "cd /srv && python -m worker.jobs monthly_report" },
    { where: "ops/crontab", schedule: "@daily", text: "node scripts/clean.js" },
  ]);
  const k8s = parseSchedules("deploy/job.yaml", "kind: Deployment\n---\nkind: CronJob\nspec:\n  schedule: \"*/5 * * * *\"\n  command: [x]\n");
  assert.equal(k8s.length, 1);
  assert.equal(k8s[0]!.schedule, "*/5 * * * *");
  assert.equal(parseSchedules(".github/workflows/nightly.yml", "on:\n  schedule:\n    - cron: '0 1 * * *'\njobs:\n  a:\n    steps:\n      - run: npx tsx scripts/sync.ts\n")[0]!.schedule, "0 1 * * *");
  assert.deepEqual(parseSchedules("app/celery.py", "app.conf.beat_schedule = {'x': {'task': 'app.tasks.cleanup', 'schedule': 60}}"), [{ where: "app/celery.py", schedule: "celery beat", text: "app.tasks.cleanup" }]);
  assert.match(parseSchedules("vercel.json", JSON.stringify({ crons: [{ path: "/api/cron/digest", schedule: "0 8 * * *" }] }))[0]!.text, /app\/api\/cron\/digest\/route/);
  const sls = parseSchedules("serverless.yml", "functions:\n  api:\n    handler: src/api.main\n    events:\n      - http: GET /\n  nightly:\n    handler: src/jobs.cleanup\n    events:\n      - schedule: rate(1 day)\n");
  assert.deepEqual(sls, [{ where: "serverless.yml", schedule: "rate(1 day)", text: "src/jobs.cleanup" }]);
});

test("SF2 + SF5: scheduled and flagged-off functions are quiet on purpose, not unobserved", async () => {
  const { l, data } = await loaded(demo());
  try {
    const f = (id: string) => data.facts.get(id)!;
    assert.deepEqual(f("src/billing/ledger.ts#exportLedger").labels, ["scheduled"]);
    assert.equal(f("src/billing/ledger.ts#exportLedger").quiet, "0 3 1 * * in deploy/ledger-cronjob.yaml");
    assert.deepEqual(f("src/billing/pricing.ts#legacyDiscount").labels, ["flag-off"]);
    assert.match(f("src/billing/pricing.ts#legacyDiscount").guidance, /flag "legacy-discount" is off in flags\/production\.json/);
    assert.deepEqual(f("src/billing/format.ts#formatCentsOld").labels, ["unobserved"]);
    assert.equal(f("src/billing/pricing.ts#applyDiscounts").labels.includes("flag-off"), false, "the function checking the flag still runs");
  } finally {
    l.cache.close();
  }
});

test("SF5: flag exports in several shapes", () => {
  const states = (t: string) => Object.fromEntries(parseFlags(t, "f.json"));
  assert.deepEqual(states('{"a": true, "b": false, "c": "off"}'), { a: true, b: false, c: false });
  assert.deepEqual(states('{"flags": {"a": {"on": false}, "b": {"enabled": true}}}'), { a: false, b: true });
  assert.deepEqual(states('{"features": [{"name": "a", "enabled": false}]}'), { a: false });
  assert.deepEqual(states('[{"key": "a", "on": true}]'), { a: true });
  assert.throws(() => parseFlags("{}", "f.json"), /no flags found/);
  assert.throws(() => parseFlags("{", "f.json"), /isn't valid JSON/);
});

test("SF5: an early-exit guard on a negated off flag marks the function itself", async () => {
  const dir = demo();
  writeFileSync(join(dir, "src/billing/format.ts"), readFileSync(join(dir, "src/billing/format.ts"), "utf8").replace("export function formatCentsOld(cents: number): string {", 'export function formatCentsOld(cents: number): string {\n  if (!flags.isOn("legacy-discount")) return "";'));
  git(dir, "commit", "-qam", "guard");
  const { l, data } = await loaded(dir);
  try {
    assert.deepEqual(data.facts.get("src/billing/format.ts#formatCentsOld")!.labels, ["flag-off"]);
  } finally {
    l.cache.close();
  }
});

test("N5: prune ranks deletion candidates and keeps scheduled and flagged code out", async () => {
  const dir = demo();
  // A second dead function that something still names: low confidence.
  writeFileSync(join(dir, "src/billing/format.ts"), `${readFileSync(join(dir, "src/billing/format.ts"), "utf8")}\nexport function oldTax(c: number): number {\n  return c;\n}\n`);
  writeFileSync(join(dir, "src/registry.ts"), 'export const jobs = ["oldTax"];\n');
  mkdirSync(join(dir, "test"));
  writeFileSync(join(dir, "test/format.test.ts"), 'import { formatCentsOld } from "../src/billing/format";\nformatCentsOld(1);\n');
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "more");
  const { l, data } = await loaded(dir);
  try {
    const r = prune(data);
    assert.deepEqual(r.candidates.map((c) => [c.symbol, c.confidence, c.references, c.testReferences]), [
      ["src/billing/format.ts#formatCentsOld", "high", 0, 2],
      ["src/billing/format.ts#oldTax", "low", 1, 0],
    ]);
    assert.equal(r.lines, 5, "low-confidence candidates aren't counted as deletable");
    assert.deepEqual(r.quiet.map((q) => q.symbol).sort(), ["src/billing/ledger.ts#exportLedger", "src/billing/pricing.ts#legacyDiscount"]);
    const md = renderPrune(r);
    assert.match(md, /^## Deletion candidates: 1 function, 5 lines \(\d+\.\d% of the code in traced files\)/);
    assert.match(md, /- \[ \] `src\/billing\/format\.ts#formatCentsOld` \(lines 5–9, 5 lines\): 0 calls in 14 days, 56,246,400 calls to the rest of src\/billing\/format\.ts, no references outside its definition except 2 in tests/);
    assert.match(md, /### Low confidence \(still referenced by name\)\n\n- \[ \] `src\/billing\/format\.ts#oldTax`.*named in 1 other place/);
    assert.match(md, /### Kept: quiet on purpose/);
  } finally {
    l.cache.close();
  }
});

test("N2: the heatmap is one self-contained HTML file with the numbers and a table view", async () => {
  const { l, data } = await loaded(demo());
  try {
    const h = renderHeatmap(data, "payments");
    assert.equal(h.files, 6);
    assert.equal(h.functions, 10);
    assert.match(h.html, /<title>payments · production heatmap<\/title>/);
    assert.match(h.html, /<b>\d+%<\/b><span class="muted">of function code ran<\/span>/);
    assert.match(h.html, /<title>src\/billing\/webhooks\.ts#handlePaymentEvent \(lines 4–7\)\n1,290 calls\/min/);
    assert.match(h.html, /quiet on purpose: 0 3 1 \* \* in deploy\/ledger-cronjob\.yaml/);
    assert.match(h.html, /<td><code>src\/billing\/format\.ts#formatCentsOld<\/code><\/td><td>💤 no calls<\/td>/);
    assert.doesNotMatch(h.html, /<script|https?:\/\/(?!github\.com\/git-ishaan)/, "no scripts and no external requests");
  } finally {
    l.cache.close();
  }
  const dir = demo();
  const r = await cli(["map", "--out", "heat.html"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /wrote heat\.html: 10 functions in 6 traced files/);
  assert.match(readFileSync(join(dir, "heat.html"), "utf8"), /^<!doctype html>/);
});

test("N3: the hook adds a file's facts once per session, and nothing for untraced files or bad input", async () => {
  const dir = demo();
  const { l } = await loaded(dir);
  const cache = new Cache(join(tmp("prodtruth-hook-"), "c.db"));
  try {
    const call = (file: string, session = "s1", event = "PostToolUse") => handleHook(JSON.stringify({ hook_event_name: event, session_id: session, tool_name: "Read", tool_input: { file_path: join(dir, file) } }), dir, () => l.load(false), cache);
    const out = JSON.parse((await call("src/billing/webhooks.ts"))!);
    assert.equal(out.hookSpecificOutput.hookEventName, "PostToolUse");
    assert.match(out.hookSpecificOutput.additionalContext, /^prodtruth: production facts for src\/billing\/webhooks\.ts, 2026-11-24 to 2026-12-08 \(14 days\)\n- handlePaymentEvent \(lines 4–7\): 🔥 hot · 1,290 calls\/min/);
    assert.match(out.hookSpecificOutput.additionalContext, /used even when nothing in this repository calls them/);
    assert.equal(await call("src/billing/webhooks.ts", "s1", "PreToolUse"), undefined, "once per session");
    assert.ok(await call("src/billing/webhooks.ts", "s2", "PreToolUse"), "a new session gets it again");
    assert.match(JSON.parse((await call("src/billing/ledger.ts"))!).hookSpecificOutput.additionalContext, /exportLedger \(lines 10–13\): ⏰ scheduled · 0 3 1 \* \* in deploy\/ledger-cronjob\.yaml/);
    assert.equal(await call("src/flags.ts"), undefined, "untraced file");
    assert.equal(await call("../outside.ts"), undefined);
    assert.equal(await handleHook("not json", dir, () => l.load(false), cache), undefined);
  } finally {
    cache.close();
    l.cache.close();
  }
  // Through the CLI: never fails, even without a config.
  const r = await cli(["hook"], tmp("prodtruth-empty-"), {}, "{}");
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "");
});

test("N3: hook --install merges into .claude/settings.json once", async () => {
  const dir = demo();
  mkdirSync(join(dir, ".claude"));
  writeFileSync(join(dir, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Bash(npm test)"] }, hooks: { PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "npm run lint" }] }] } }));
  const first = await cli(["hook", "--install"], dir);
  assert.match(first.stdout, /added the prodtruth hook/);
  const again = await cli(["hook", "--install"], dir);
  assert.match(again.stdout, /already has the prodtruth hook/);
  const s = JSON.parse(readFileSync(join(dir, ".claude/settings.json"), "utf8"));
  assert.deepEqual(s.permissions, { allow: ["Bash(npm test)"] });
  assert.deepEqual(s.hooks.PostToolUse.map((m: { matcher: string }) => m.matcher), ["Write", "Read"]);
  assert.deepEqual(s.hooks.PreToolUse, [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "npx -y prodtruth hook", timeout: 30 }] }]);
  assert.equal(installHook(dir).added, false);
});

test("N4: annotations land on the changed lines, most important first, escaped for GitHub", async () => {
  const dir = demo();
  git(dir, "checkout", "-q", "-b", "feature");
  writeFileSync(join(dir, "src/billing/ledger.ts"), readFileSync(join(dir, "src/billing/ledger.ts"), "utf8").replace("entries.push({ id, cents });", "entries.push({ id, cents: Math.round(cents) });"));
  writeFileSync(join(dir, "src/billing/webhooks.ts"), 'import { refund } from "./charge";\n');
  git(dir, "commit", "-qam", "change");
  const { l, data } = await loaded(dir);
  try {
    const a = renderAnnotations(prImpact(data, "main"));
    assert.equal(a.length, 2);
    assert.match(a[0]!, /^::warning file=src\/billing\/webhooks\.ts,title=prodtruth%3A deletes a function production still runs::handlePaymentEvent: 1,290 calls\/min · 0\.00%25 errors%0A/);
    assert.match(a[1]!, /^::notice file=src\/billing\/ledger\.ts,line=6,title=prodtruth%3A hot path::recordEntry: 2,790 calls\/min/);
    assert.ok(a.every((x) => !x.includes("\n")));
  } finally {
    l.cache.close();
  }
  const r = await cli(["annotate", "main"], dir);
  assert.equal(r.code, 0);
  assert.equal(r.stdout.trim().split("\n").length, 2);
});

test("N1: demo builds the service and tells the story from real facts", async () => {
  const root = tmp("prodtruth-demo-cli-");
  const r = await cli(["demo", join(root, "d"), "--plain"], root);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Nothing in this repository calls these 4 functions:\n {5}src\/app\/api\/checkout\/route\.ts#POST\n {5}src\/billing\/webhooks\.ts#handlePaymentEvent\n {5}src\/billing\/ledger\.ts#exportLedger\n {5}src\/billing\/format\.ts#formatCentsOld/);
  assert.match(r.stdout, /handlePaymentEvent +🔥 hot, 1,290 calls\/min +KEEP: called from outside this repository/);
  assert.match(r.stdout, /exportLedger +⏰ scheduled \(0 3 1 \* \* in deploy\/ledger-cronjob\.yaml\) +KEEP/);
  assert.match(r.stdout, /formatCentsOld +💤 0 calls in 14 days, file is busy, not scheduled +safe to delete \(ask first\)/);
  assert.match(r.stdout, /Going by the code alone, all 4 look deletable\. Production uses 3 of them; 1 can go \(ask first\)\./);
  const again = await cli(["demo", join(root, "d")], root);
  assert.equal(again.code, 2);
  assert.match(again.stderr, /isn't empty/);
});

test("MCP: the new labels pass the tools' output schemas", async () => {
  const { l } = await loaded(demo());
  const server = createServer({ load: (refresh) => l.load(refresh), version: "test" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  try {
    const r = await client.callTool({ name: "get_runtime_facts", arguments: { file: "src/billing/ledger.ts" } });
    assert.equal(r.isError, undefined, JSON.stringify(r.content));
    const labels = (r.structuredContent as { facts: { name: string; labels: string[] }[] }).facts.map((f) => [f.name, f.labels]);
    assert.deepEqual(labels, [["recordEntry", ["hot"]], ["exportLedger", ["scheduled"]]]);
  } finally {
    await client.close();
    l.cache.close();
  }
});
