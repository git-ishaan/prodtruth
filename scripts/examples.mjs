// Runs every command documented in README.md and docs/guide.md against the fixture service.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { serviceRepo, SPANS_CSV } from "../dist/test/fixtures/service.js";

const bin = fileURLToPath(new URL("../dist/src/bin.js", import.meta.url));
const dir = serviceRepo();
const env = { ...process.env, NO_COLOR: "1", PRODTRUTH_CACHE_DIR: mkdtempSync(join(tmpdir(), "prodtruth-examples-")) };
let failed = 0;
const run = (args, okCodes = [0], input, cwd = dir) => {
  const r = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: "utf8", env, input });
  console.log(`$ prodtruth ${args.join(" ")}\n${(r.stdout + r.stderr).trim().split("\n").slice(0, 14).join("\n")}\n`);
  if (!okCodes.includes(r.status)) failed++, console.error(`^ exited ${r.status}\n`);
};

run(["init", "--import", "telemetry/spans.csv", "--sentry", "acme/api"]);
// Drop Sentry again (no token in CI) and add the exported span statistics.
writeFileSync(join(dir, "prodtruth.json"), JSON.stringify({ import: ["telemetry/spans.csv"], windowDays: 14 }, null, 2));
execFileSync("git", ["-C", dir, "checkout", "-q", "-b", "feature"]);
const { mkdirSync, readFileSync } = await import("node:fs");
mkdirSync(join(dir, "telemetry"), { recursive: true });
writeFileSync(join(dir, "telemetry/spans.csv"), SPANS_CSV);
writeFileSync(join(dir, "src/billing/charge.ts"), readFileSync(join(dir, "src/billing/charge.ts"), "utf8").replace("provider.charge(customer, cents)", "provider.charge(customer, Math.round(cents))"));
execFileSync("git", ["-C", dir, "add", "-A"]);
execFileSync("git", ["-C", dir, "commit", "-qm", "Round cents"]);

run(["check"], [1]); // the fixture has 3 malformed rows on purpose
run(["check", "--json"], [1]);
run(["facts", "src/billing/charge.ts#chargeCard"]);
run(["facts", "src/billing/charge.ts", "--json"]);
run(["hot"]);
run(["hot", "--limit", "3", "--json"]);
run(["errors"]);
run(["unobserved"]);
run(["unobserved", "--json", "--refresh"]);
run(["impact", "main"], [1]); // touches a hot path
run(["impact", "main", "--json", "--quiet"], [1]);
run(["comment", "main"]);
run(["comment", "main", "--always", "--plain"]);
run(["prune"]);
run(["prune", "--json"]);
run(["map", "--out", "map.html"]);
run(["annotate", "main"]);
run(["hook"], [0], JSON.stringify({ hook_event_name: "PostToolUse", session_id: "examples", tool_name: "Read", tool_input: { file_path: join(dir, "src/billing/charge.ts") } }));
run(["hook", "--install"]);
run(["demo", "--plain"], [0], undefined, tmpdir());
run(["--version"]);

// prodtruth serve, as an agent starts it.
const client = new Client({ name: "examples", version: "1" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "serve"], cwd: dir, env }));
const tools = (await client.listTools()).tools.map((t) => t.name);
const facts = await client.callTool({ name: "get_runtime_facts", arguments: { symbol: "src/billing/charge.ts#chargeCard" } });
console.log(`$ prodtruth serve  (MCP over stdio)\ntools: ${tools.join(", ")}\nget_runtime_facts → labels ${JSON.stringify(facts.structuredContent.facts[0].labels)}\n`);
if (tools.length !== 4 || !facts.structuredContent.facts[0].labels.includes("hot")) failed++;
await client.close();

if (failed) {
  console.error(`${failed} example(s) failed`);
  process.exit(1);
}
console.log("all examples ran");
