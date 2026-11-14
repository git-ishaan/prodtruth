import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { main, loader } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { createServer, INSTRUCTIONS } from "../src/mcp.js";
import { SENTRY, serviceRepo, SPANS_CSV } from "./fixtures/service.js";

const NOW = new Date("2026-11-15T00:00:00Z");

async function cli(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}, now = NOW) {
  let stdout = "";
  let stderr = "";
  const code = await main(args, { stdout: (s) => (stdout += `${s}\n`), stderr: (s) => (stderr += `${s}\n`), env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: process.env.HOME, ...env }, cwd, isTTY: false, now: () => now });
  return { code, stdout, stderr };
}

function setup(config: object = {}) {
  const dir = serviceRepo();
  writeFileSync(join(dir, "telemetry.csv"), SPANS_CSV);
  writeFileSync(join(dir, "prodtruth.json"), JSON.stringify({ import: "telemetry.csv", ...config }));
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-qm", "telemetry"], { cwd: dir });
  return { dir, cacheDir: mkdtempSync(join(tmpdir(), "prodtruth-cache-")) };
}

async function fakeSentry() {
  const requests: string[] = [];
  const server = httpServer((req, res) => {
    requests.push(req.url!);
    if (req.headers.authorization !== "Bearer sentry-test") return res.writeHead(401).end("{}");
    if (req.url!.startsWith("/api/0/projects/acme/api/issues/")) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(SENTRY.issues));
    const m = /\/api\/0\/organizations\/acme\/issues\/(\d+)\/events\/latest\//.exec(req.url!);
    if (m && SENTRY.events[m[1]!]) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(SENTRY.events[m[1]!]));
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, close: () => server.close() };
}

test("A1 + Phase 0 check: malformed rows are listed with row numbers; unmapped telemetry says why; top functions map", async () => {
  const { dir, cacheDir } = setup();
  const r = await cli(["check"], dir, { PRODTRUTH_CACHE_DIR: cacheDir });
  assert.equal(r.code, 1, "malformed rows make check exit 1");
  assert.match(r.stdout, /telemetry\.csv: 9 rows {2}3 malformed rows skipped \(see prodtruth check\)/);
  assert.match(r.stdout, /Mapped 8 of 9 observations to functions at HEAD/);
  assert.match(r.stdout, /Top functions by calls: 8 of 10 mapped|Top functions by calls: \d+ of \d+ mapped \(\d+%/);
  assert.match(r.stdout, /telemetry\.csv row 10: function is required/);
  assert.match(r.stdout, /telemetry\.csv row 11: calls must be a whole number ≥ 0 \(got "ten"\)/);
  assert.match(r.stdout, /\/app\/vendor\/lib\.js helper: file not in the repository/);
  const j = JSON.parse((await cli(["check", "--json"], dir, { PRODTRUTH_CACHE_DIR: cacheDir })).stdout);
  assert.equal(j.malformedRows.length, 3);
  assert.equal(j.topFunctions.mapped, j.topFunctions.checked - 1, "only the vendor file is unmapped among top functions");
});

test("A3: version drift is shown when the release isn't HEAD, per file", async () => {
  const { dir, cacheDir } = setup();
  writeFileSync(join(dir, "src/billing/charge.ts"), readFileSync(join(dir, "src/billing/charge.ts"), "utf8").replace('throw new Error("charge failed")', 'throw new Error("charge declined")'));
  execFileSync("git", ["commit", "-qam", "Change the error message"], { cwd: dir });
  const r = JSON.parse((await cli(["facts", "src/billing/charge.ts#chargeCard", "--json"], dir, { PRODTRUTH_CACHE_DIR: cacheDir })).stdout);
  const f = r.facts[0];
  assert.deepEqual(f.release, { release: "v1.0.0", headDriftCommits: 2, fileChanged: true, note: "2 commits since this release; this file changed since then, so the facts may describe older code" });
  assert.deepEqual(f.labels, ["hot", "error-prone"]);
  assert.equal(f.dataWindow, "2026-11-01 to 2026-11-15 (14 days)");
  const routes = JSON.parse((await cli(["facts", "src/api/routes.ts#health", "--json"], dir, { PRODTRUTH_CACHE_DIR: cacheDir })).stdout).facts[0];
  assert.equal(routes.release.fileChanged, false);
  const text = await cli(["facts", "src/billing/charge.ts", "--plain"], dir, { PRODTRUTH_CACHE_DIR: cacheDir });
  assert.match(text.stdout, /src\/billing\/charge\.ts#chargeCard {2}\(lines 3–7\) {2}\[hot\] \[error-prone\]\n {2}28,770 calls\/min \(580,000,000 total\), 0\.21% errors \(1,218,000\), p95 180 ms\n {2}2026-11-01 to 2026-11-15 \(14 days\), span-import, release v1\.0\.0 \(2 commits since this release; this file changed/);
  // A release that isn't a git revision.
  writeFileSync(join(dir, "telemetry.csv"), SPANS_CSV.replace(/v1\.0\.0/g, "build-8812"));
  const unknown = JSON.parse((await cli(["facts", "src/api/routes.ts#health", "--json"], dir, { PRODTRUTH_CACHE_DIR: cacheDir })).stdout).facts[0];
  assert.equal(unknown.release.note, "release build-8812 isn't a commit or tag in this repository, so drift is unknown");
});

test("A4: list_unobserved always carries the caveat; untraced files are 'no data', never unobserved", async () => {
  const { dir, cacheDir } = setup();
  const u = JSON.parse((await cli(["unobserved", "--json"], dir, { PRODTRUTH_CACHE_DIR: cacheDir })).stdout);
  assert.match(u.caveat, /not proof the code is unused: scheduled jobs/);
  assert.deepEqual(u.candidates.map((c: { symbol: string }) => c.symbol), ["gateway/handler.go#Ping", "src/billing/charge.ts#formatAmount", "src/billing/charge.ts#Invoices.legacyExport", "worker/jobs.py#monthly_report"]);
  assert.ok(u.candidates.every((c: { caveat: string; guidance: string }) => c.caveat === u.caveat && c.guidance.includes("Ask the user before deleting")));
  const none = JSON.parse((await cli(["facts", "src/billing/provider.ts#retryPolicy", "--json"], dir, { PRODTRUTH_CACHE_DIR: cacheDir })).stdout).facts[0];
  assert.deepEqual(none.labels, []);
  assert.match(none.guidance, /No production data for this file/);
  const text = await cli(["unobserved"], dir, { PRODTRUTH_CACHE_DIR: cacheDir });
  assert.match(text.stdout, /^No calls were observed in this window\. That is not proof/);
});

test("A2 + A7: the Sentry adapter aggregates per function, keeps no payloads, and its results are cached for the TTL", async () => {
  const sentry = await fakeSentry();
  try {
    const { dir, cacheDir } = setup({ import: [], sentry: { org: "acme", project: "api", baseUrl: sentry.url }, cacheTtlSeconds: 3600 });
    const env = { PRODTRUTH_CACHE_DIR: cacheDir, SENTRY_AUTH_TOKEN: "sentry-test" };
    const r = JSON.parse((await cli(["errors", "--json"], dir, env)).stdout);
    assert.deepEqual(
      r.errorProne.map((f: { symbol: string; errors: { total: number; topIssues: { title: string }[] } }) => [f.symbol, f.errors.total, f.errors.topIssues[0]!.title]),
      [["src/billing/charge.ts#chargeCard", 4200, "Error: charge failed"]],
    );
    const facts = JSON.parse((await cli(["facts", "worker/jobs.py#Reconciler.reconcile", "--json"], dir, env)).stdout).facts[0];
    assert.equal(facts.errors.total, 12);
    assert.equal(facts.calls, undefined, "Sentry events are errors, never calls");
    assert.equal(facts.errors.topIssues[0].url, "https://acme.sentry.io/issues/102/");
    // Issue 103 has no events in the window, so its event wasn't even requested.
    assert.ok(!sentry.requests.some((u) => u.includes("/issues/103/")));
    const firstRun = sentry.requests.length;
    assert.equal(firstRun, 3, "issue list + 2 latest events");
    // Within the TTL: served from the cache.
    await cli(["hot"], dir, env, new Date(NOW.getTime() + 30 * 60_000));
    assert.equal(sentry.requests.length, firstRun);
    // --refresh bypasses it.
    await cli(["hot", "--refresh"], dir, env, new Date(NOW.getTime() + 31 * 60_000));
    assert.equal(sentry.requests.length, firstRun * 2);
    // After the TTL (counted from the refresh): fetched again.
    await cli(["hot"], dir, env, new Date(NOW.getTime() + 31 * 60_000 + 3601_000));
    assert.equal(sentry.requests.length, firstRun * 3);
    // The event payload (with a card number in its message) is never stored.
    const db = readdirSync(cacheDir).find((f) => f.endsWith(".db"))!;
    const raw = readFileSync(join(cacheDir, db)).toString("latin1");
    assert.ok(raw.includes("charge failed") && !raw.includes("4111"), "titles cached, payloads not");
    // Errors from Sentry are clear.
    const noToken = await cli(["hot"], dir, { PRODTRUTH_CACHE_DIR: mkdtempSync(join(tmpdir(), "c-")) });
    assert.equal(noToken.code, 2);
    assert.match(noToken.stderr, /Sentry: set SENTRY_AUTH_TOKEN to an auth token with read-only scopes/);
    const bad = await cli(["hot"], dir, { PRODTRUTH_CACHE_DIR: mkdtempSync(join(tmpdir(), "c-")), SENTRY_AUTH_TOKEN: "wrong" });
    assert.match(bad.stderr, /Sentry rejected the token in SENTRY_AUTH_TOKEN \(401\)/);
  } finally {
    sentry.close();
  }
});

test("A5 + A6: the MCP server publishes instructions and JSON schemas, answers tools, and returns structured errors", async () => {
  const { dir, cacheDir } = setup();
  const cfg = loadConfig(dir);
  const l = loader(dir, cfg, { ...process.env, PRODTRUTH_CACHE_DIR: cacheDir }, () => NOW);
  const server = createServer({ load: l.load, version: "test" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    assert.equal(client.getInstructions(), INSTRUCTIONS);
    assert.match(INSTRUCTIONS, /Call get_runtime_facts on a function before you:\n- delete it/);
    assert.match(INSTRUCTIONS, /unobserved: no calls were seen in the window\. That is NOT proof it's unused/);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["get_runtime_facts", "list_hot_paths", "list_unobserved", "pr_impact"]);
    for (const t of tools) {
      assert.equal(t.inputSchema.type, "object", t.name);
      assert.equal(t.outputSchema?.type, "object", t.name);
      assert.equal(t.annotations?.readOnlyHint, true, t.name);
    }
    const facts = await client.callTool({ name: "get_runtime_facts", arguments: { symbol: "src/billing/charge.ts#chargeCard" } });
    const sc = facts.structuredContent as { facts: { labels: string[]; calls: { perMinute: number } }[]; meta: { sources: { name: string }[] } };
    assert.deepEqual(sc.facts[0]!.labels, ["hot", "error-prone"]);
    assert.equal(sc.meta.sources[0]!.name, "telemetry.csv");
    const hot = (await client.callTool({ name: "list_hot_paths", arguments: { limit: 2 } })).structuredContent as { hot: { symbol: string }[] };
    assert.equal(hot.hot.length, 2);
    const unobs = (await client.callTool({ name: "list_unobserved", arguments: {} })).structuredContent as { caveat: string; candidates: { caveat: string }[] };
    assert.ok(unobs.candidates.length > 0 && unobs.candidates.every((c) => c.caveat === unobs.caveat));
    const bad = await client.callTool({ name: "get_runtime_facts", arguments: { symbol: "src/billing/charge.ts#nope" } });
    assert.equal(bad.isError, true);
    const err = JSON.parse((bad.content as { text: string }[])[0]!.text);
    assert.equal(err.error.code, "not_found");
    assert.match(err.error.message, /No function "nope" in src\/billing\/charge\.ts\. Functions there: chargeCard, refund/);
    const badFile = await client.callTool({ name: "get_runtime_facts", arguments: { file: "nope.ts" } });
    assert.equal(JSON.parse((badFile.content as { text: string }[])[0]!.text).error.code, "not_found");
    const invalid = await client.callTool({ name: "list_hot_paths", arguments: { limit: 0 } });
    assert.equal(invalid.isError, true, "schema validation rejects bad input");
  } finally {
    await client.close();
    l.cache.close();
  }
});

test("A8: pr_impact and the PR comment list the hot and error-prone functions a diff touches, including deletions", async () => {
  const { dir, cacheDir } = setup();
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  git("checkout", "-qb", "feature");
  const charge = readFileSync(join(dir, "src/billing/charge.ts"), "utf8").replace("const res = await provider.charge(customer, cents);", "const res = await provider.charge(customer, Math.round(cents));");
  writeFileSync(join(dir, "src/billing/charge.ts"), charge);
  const jobs = readFileSync(join(dir, "worker/jobs.py"), "utf8").replace(/ {4}def reconcile\(self, item\):\n(?: {8}.*\n)+\n/, "");
  writeFileSync(join(dir, "worker/jobs.py"), jobs);
  git("commit", "-qam", "Round cents; drop reconcile");
  const env = { PRODTRUTH_CACHE_DIR: cacheDir };
  const impact = await cli(["impact", "main", "--json"], dir, env);
  assert.equal(impact.code, 1, "touching hot code exits 1");
  const j = JSON.parse(impact.stdout);
  assert.deepEqual(j.hot, ["src/billing/charge.ts#chargeCard"]);
  assert.deepEqual(j.errorProne.sort(), ["src/billing/charge.ts#chargeCard", "worker/jobs.py#Reconciler.reconcile"]);
  const removed = j.touched.find((t: { symbol: string }) => t.symbol === "worker/jobs.py#Reconciler.reconcile");
  assert.equal(removed.change, "removed");
  assert.match(removed.guidance, /^This function still runs in production and this change deletes it\. Error-prone/);
  const md = (await cli(["comment", "main"], dir, env)).stdout;
  assert.match(md, /^<!-- prodtruth:pr-impact -->\n\*\*prodtruth:\*\* This PR touches 1 hot path and 2 error-prone functions\./);
  assert.match(md, /\| `src\/billing\/charge\.ts#chargeCard` \| modified \| hot, error-prone \| 28,770\/min \| 0\.21% \| 2026-11-01 to 2026-11-15 \(14 days\) \(file changed since that release\) \|/);
  assert.match(md, /\| `worker\/jobs\.py#Reconciler\.reconcile` \| removed \| error-prone \| 4\/min \| 3\.00% \|/);
  // Nothing hot touched: no comment unless --always.
  git("checkout", "-qb", "docs", "main");
  writeFileSync(join(dir, "README.md"), "# fixture service\n\nMore docs.\n");
  git("commit", "-qam", "Docs");
  assert.equal((await cli(["comment", "main"], dir, env)).stdout, "");
  assert.match((await cli(["comment", "main", "--always"], dir, env)).stdout, /This PR touches no hot or error-prone functions\./);
  assert.equal((await cli(["impact", "main"], dir, env)).code, 0);
});

test("init writes a config and prints the MCP setup; usage errors exit 2", async () => {
  const dir = serviceRepo();
  const r = await cli(["init", "--sentry", "acme/api"], dir);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /claude mcp add prodtruth -- npx -y prodtruth serve/);
  const cfg = JSON.parse(readFileSync(join(dir, "prodtruth.json"), "utf8"));
  assert.deepEqual(cfg.import, ["telemetry/spans.csv"]);
  assert.deepEqual(cfg.sentry, { org: "acme", project: "api", tokenEnv: "SENTRY_AUTH_TOKEN" });
  assert.equal((await cli(["init"], dir)).code, 2, "never overwrites");
  const missing = await cli(["hot"], dir, { SENTRY_AUTH_TOKEN: "" });
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /No telemetry could be loaded: telemetry\/spans\.csv: telemetry\/spans\.csv not found/);
  for (const [args, re] of [
    [["facts"], /Usage: prodtruth facts/],
    [["hot", "--limit", "0"], /--limit must be a whole number/],
    [["frob"], /Unknown command "frob"/],
    [["init", "--sentry", "acme"], /--sentry takes "org\/project"/],
  ] as [string[], RegExp][]) {
    const d = args[0] === "init" ? serviceRepo() : setup().dir;
    const x = await cli(args, d);
    assert.equal(x.code, 2, args.join(" "));
    assert.match(x.stderr, re, args.join(" "));
  }
  assert.match((await cli(["hot"], tmpdir())).stderr, /Not inside a git repository/);
});

test("the real binary serves MCP over stdio", async () => {
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const { dir, cacheDir } = setup();
  const bin = fileURLToPath(new URL("../src/bin.js", import.meta.url));
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin, "serve"], cwd: dir, env: { ...(process.env as Record<string, string>), PRODTRUTH_CACHE_DIR: cacheDir }, stderr: "pipe" });
  const client = new Client({ name: "stdio-test", version: "1" });
  await client.connect(transport);
  try {
    assert.match(client.getInstructions() ?? "", /^prodtruth gives production facts/);
    const r = await client.callTool({ name: "get_runtime_facts", arguments: { file: "src/api/routes.ts" } });
    const facts = (r.structuredContent as { facts: { symbol: string }[] }).facts;
    assert.deepEqual(facts.map((f) => f.symbol), ["src/api/routes.ts#handleCharge", "src/api/routes.ts#health"]);
  } finally {
    await client.close();
  }
});
