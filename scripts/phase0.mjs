// Phase 0: how well do production frames and span names map to the right function in real code?
// Ground truth comes from each language's own parser (Python ast, go/parser, @babel/parser), not from
// prodtruth's index. Frames are generated in the formats each runtime reports.
//
//   node scripts/phase0.mjs <lang> <repo> <truth.jsonl> [samples]
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mapObservation, repoIndex } from "../dist/src/index.js";

const [lang, root, truthFile, samplesArg] = process.argv.slice(2);
const samples = Number(samplesArg ?? 60);
const all = readFileSync(truthFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((t) => !t.nested);
// A name defined twice in one scope (Python @overload stubs, redefinitions): only the last definition ever runs.
const lastDef = new Map(all.map((t) => [`${t.file}|${t.owner ?? ""}|${t.name}`, t]));
const truth = all.filter((t) => lastDef.get(`${t.file}|${t.owner ?? ""}|${t.name}`) === t);
const files = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const repo = repoIndex(root, files);

// Seeded shuffle, so the sample is the same every run.
let seed = 42;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const pick = [...truth].sort(() => rand() - 0.5).slice(0, samples);

const mid = (t) => t.start + Math.floor((t.end - t.start) / 2) + (t.end > t.start ? 1 : 0);
const module = (f) => f.replace(/\.py$/, "").replace(/\/__init__$/, "").replace(/\//g, ".").replace(/^src\./, "");
const formats = {
  py: {
    "Sentry frame (abs_path, co_name, line)": (t) => ({ file: `/app/${t.file}`, function: t.name, line: mid(t) }),
    "Span row (module.Class.func, no line)": (t) => ({ file: `/usr/src/app/${t.file}`, function: [module(t.file), t.owner, t.name].filter(Boolean).join(".") }),
  },
  go: {
    "Sentry frame ((*T).M, line)": (t) => ({ file: `/go/src/github.com/spf13/cobra/${t.file}`, function: t.owner ? `(*${t.owner}).${t.name}` : t.name, line: mid(t) }),
    "Span row (pkg/path.(*T).M, no line)": (t) => ({ file: `/build/${t.file}`, function: `github.com/spf13/cobra.${t.owner ? `(*${t.owner}).` : ""}${t.name}` }),
  },
  ts: {
    "V8 frame (Class.method, line)": (t) => ({ file: `/app/${t.file}`, function: t.owner ? `${t.owner}.${t.name}` : t.name, line: mid(t) }),
    "Span row (name only, no line)": (t) => ({ file: `webpack:///./${t.file}`, function: t.name }),
  },
}[lang];

console.log(`${lang} · ${root.split("/").pop()} · ${truth.length} functions, sampled ${pick.length} (seed 42)\n`);
for (const [name, make] of Object.entries(formats)) {
  let ok = 0;
  const misses = [];
  for (const t of pick) {
    const obs = { ...make(t), windowStart: "2026-11-01T00:00:00Z", windowEnd: "2026-11-15T00:00:00Z", source: "span-import", calls: 1 };
    const m = mapObservation(obs, repo);
    if (m.symbol && m.symbol.file === t.file && m.symbol.start === t.start) ok++;
    else misses.push(`${t.file}:${t.start} ${t.owner ? `${t.owner}.` : ""}${t.name} → ${m.symbol ? `${m.symbol.file}:${m.symbol.start} ${m.symbol.qualified}` : m.reason}`);
  }
  console.log(`  ${name.padEnd(40)} ${ok}/${pick.length} (${Math.round((ok / pick.length) * 100)}%)`);
  for (const x of misses.slice(0, 8)) console.log(`      miss: ${x}`);
}
