/** N5: functions that look safe to delete, ranked by how sure the data is. */
import { execFileSync } from "node:child_process";
import type { Loaded } from "./engine.js";
import { UNOBSERVED_CAVEAT, windowLabel, type Facts } from "./facts.js";

export type Confidence = "high" | "medium" | "low";

export interface PruneCandidate {
  symbol: string;
  file: string;
  lines: [number, number];
  size: number;
  confidence: Confidence;
  /** Mentions of the name outside its definition, not counting tests. */
  references: number;
  testReferences: number;
  /** Calls to other functions in the same file during the window: proof the file's tracing works. */
  fileCalls: number;
  why: string;
}

export interface PruneResult {
  window: string;
  windowDays: number;
  caveat: string;
  candidates: PruneCandidate[];
  /** Lines in candidates, and in all functions of traced files. */
  lines: number;
  tracedLines: number;
  /** Functions left out because they run on a schedule or behind an off flag. */
  quiet: { symbol: string; label: string; why: string }[];
}

const TEST = /(?:^|\/)(?:tests?|__tests__|spec|e2e)\/|[._-](?:test|spec)\.\w+$|_test\.go$|(?:^|\/)test_[^/]+\.py$/;

/** Every line mentioning `name` as a whole word in tracked files ("file:line"). */
export function mentions(root: string, name: string): { file: string; line: number }[] {
  try {
    return execFileSync("git", ["grep", "-n", "-I", "-w", "-F", "-e", name], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] })
      .split("\n")
      .map((l) => /^(.+?):(\d+):/.exec(l))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({ file: m[1]!, line: Number(m[2]) }));
  } catch {
    return [];
  }
}

const n = (x: number) => Math.round(x).toLocaleString("en-US");

export function prune(l: Loaded, limit = 50): PruneResult {
  const windowDays = l.window ? (Date.parse(l.window.end) - Date.parse(l.window.start)) / 86_400_000 : 0;
  const all = [...l.facts.values()];
  const tracedFiles = new Set(all.filter((f) => f.calls).map((f) => f.file));
  const fileCalls = new Map<string, number>();
  for (const f of all) if (f.calls) fileCalls.set(f.file, (fileCalls.get(f.file) ?? 0) + f.calls.total);
  const tracedLines = [...tracedFiles].reduce((s, file) => s + l.repo.symbols(file).filter((x) => !l.repo.symbols(file).some((p) => p !== x && p.start <= x.start && x.end <= p.end)).reduce((t, x) => t + x.end - x.start + 1, 0), 0);
  const unobserved = all.filter((f) => f.labels.includes("unobserved"));
  // A method inside an unobserved class is listed through the class, not twice.
  const ids = new Set(unobserved.map((f) => f.symbol));
  const outer = unobserved.filter((f) => !unobserved.some((p) => p !== f && p.file === f.file && p.lines[0] <= f.lines[0] && f.lines[1] <= p.lines[1] && ids.has(p.symbol)));
  const candidates = outer.map((f): PruneCandidate => {
    const short = f.name.split(".").at(-1)!;
    const refs = mentions(l.root, short).filter((m) => !(m.file === f.file && m.line >= f.lines[0] && m.line <= f.lines[1]));
    const testRefs = refs.filter((m) => TEST.test(m.file)).length;
    const references = refs.length - testRefs;
    const calls = fileCalls.get(f.file) ?? 0;
    const confidence: Confidence = references > 0 ? "low" : windowDays >= 14 && calls >= 1000 ? "high" : "medium";
    const why = [
      `0 calls in ${n(windowDays)} days`,
      `${n(calls)} calls to the rest of ${f.file}`,
      references ? `named in ${references} other place${references === 1 ? "" : "s"} (called dynamically, exported, or configured?)` : `no references outside its definition${testRefs ? ` except ${testRefs} in tests` : ""}`,
      "not scheduled, not behind an off flag",
    ].join(", ");
    return { symbol: f.symbol, file: f.file, lines: f.lines, size: f.lines[1] - f.lines[0] + 1, confidence, references, testReferences: testRefs, fileCalls: calls, why };
  });
  const rank = { high: 0, medium: 1, low: 2 };
  candidates.sort((a, b) => rank[a.confidence] - rank[b.confidence] || b.size - a.size || a.symbol.localeCompare(b.symbol));
  const quiet = all.filter((f: Facts) => f.quiet).map((f) => ({ symbol: f.symbol, label: f.labels.find((x) => x === "scheduled" || x === "flag-off")!, why: f.quiet! }));
  return {
    window: l.window ? windowLabel(l.window.start, l.window.end) : "no data",
    windowDays,
    caveat: UNOBSERVED_CAVEAT,
    candidates: candidates.slice(0, limit),
    lines: candidates.filter((c) => c.confidence !== "low").reduce((s, c) => s + c.size, 0),
    tracedLines,
    quiet,
  };
}

/** A Markdown checklist to paste into an issue or hand to an agent. */
export function renderPrune(r: PruneResult): string {
  if (!r.candidates.length) return `No deletion candidates: every function in traced files ran in ${r.window}${r.quiet.length ? `, or runs on a schedule or behind an off flag (${r.quiet.length})` : ""}.`;
  const sure = r.candidates.filter((c) => c.confidence !== "low");
  const pct = r.tracedLines ? ` (${((r.lines / r.tracedLines) * 100).toFixed(1)}% of the code in traced files)` : "";
  const out = [`## Deletion candidates: ${sure.length} function${sure.length === 1 ? "" : "s"}, ${n(r.lines)} lines${pct}`, "", `Production data: ${r.window}. ${r.caveat}`, ""];
  for (const level of ["high", "medium", "low"] as const) {
    const list = r.candidates.filter((c) => c.confidence === level);
    if (!list.length) continue;
    out.push(`### ${level === "high" ? "High confidence" : level === "medium" ? "Medium confidence (short window or little traffic in the file)" : "Low confidence (still referenced by name)"}`, "");
    for (const c of list) out.push(`- [ ] \`${c.symbol}\` (lines ${c.lines[0]}–${c.lines[1]}, ${c.size} lines): ${c.why}`);
    out.push("");
  }
  if (r.quiet.length) out.push("### Kept: quiet on purpose", "", ...r.quiet.map((q) => `- \`${q.symbol}\`: ${q.label === "scheduled" ? "runs on a schedule" : "behind an off flag"} (${q.why})`), "");
  return out.join("\n").trimEnd();
}
