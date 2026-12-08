/** N3: a Claude Code hook that puts a file's production facts in the agent's context when it reads or edits the file. */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { Cache } from "./cache.js";
import { factsFor, type Loaded } from "./engine.js";
import type { Facts } from "./facts.js";

export interface HookInput {
  hook_event_name?: string;
  session_id?: string;
  tool_name?: string;
  tool_input?: { file_path?: string };
  cwd?: string;
}

const n = (x: number) => Math.round(x).toLocaleString("en-US");

function line(f: Facts): string {
  const marks = f.labels.map((l) => (l === "hot" ? "🔥 hot" : l === "error-prone" ? "⚠️ error-prone" : l === "unobserved" ? "💤 no calls in the window" : l === "scheduled" ? "⏰ scheduled" : "🚩 behind an off flag"));
  const stats = [f.calls ? `${n(f.calls.perMinute)} calls/min` : "", f.errors ? (f.errors.rate !== undefined ? `${(f.errors.rate * 100).toFixed(2)}% errors` : `${n(f.errors.perDay)} errors/day`) : "", f.latency?.p95ms !== undefined ? `p95 ${f.latency.p95ms} ms` : "", f.quiet ?? ""].filter(Boolean);
  const where = f.lines[0] === f.lines[1] ? `line ${f.lines[0]}` : `lines ${f.lines[0]}–${f.lines[1]}`;
  return `- ${f.name} (${where}): ${[...(marks.length ? marks : [f.calls ? "runs in production" : "no production data"]), ...stats].join(" · ")}`;
}

/** The context text for a file, or undefined when the telemetry says nothing about it. */
export function hookText(l: Loaded, file: string): string | undefined {
  let facts: Facts[];
  try {
    facts = factsFor(l, { file });
  } catch {
    return undefined;
  }
  const known = facts.filter((f) => f.calls || f.errors || f.labels.length);
  if (!known.length) return undefined;
  const labels = new Set(known.flatMap((f) => f.labels));
  const rules = [
    labels.has("hot") ? "Hot paths: keep behavior identical, run or add tests first, and say in your summary that you changed a hot path." : "",
    labels.has("error-prone") ? "Error-prone: read the errors before changing error handling; never hide them." : "",
    labels.has("unobserved") ? "No calls in the window is NOT proof code is unused (cron jobs, rare paths, unsampled services): ask the user before deleting it." : "",
    labels.has("scheduled") || labels.has("flag-off") ? "Scheduled or flagged-off code is quiet on purpose: don't delete it as dead." : "",
    known.some((f) => f.calls) ? "Functions that run in production are used even when nothing in this repository calls them (routes, handlers, reflection, other services)." : "",
  ].filter(Boolean);
  const first = known.find((f) => f.windowStart);
  const drift = known.find((f) => f.release?.fileChanged);
  return [
    `prodtruth: production facts for ${file}${first ? `, ${first.dataWindow}` : ""}`,
    ...known.slice(0, 25).map(line),
    ...(known.length > 25 ? [`- and ${known.length - 25} more (prodtruth facts ${file})`] : []),
    ...(drift ? [`This file changed since release ${drift.release!.release}, so the facts may describe older code.`] : []),
    ...rules,
  ].join("\n");
}

/**
 * Handles one hook call: the JSON Claude Code sends on stdin → the JSON to print, or undefined for nothing.
 * Each file's facts are added once per session (and again after a new commit), so repeated reads don't repeat them.
 */
export async function handleHook(raw: string, root: string, load: () => Promise<Loaded>, cache: Cache): Promise<string | undefined> {
  let input: HookInput;
  try {
    input = JSON.parse(raw) as HookInput;
  } catch {
    return undefined;
  }
  const path = input.tool_input?.file_path;
  if (!path) return undefined;
  const abs = isAbsolute(path) ? path : join(root, path);
  // Resolve symlinks on both sides (macOS /tmp is /private/tmp), so the path is relative to the real root.
  const file = relative(realpathSync(root), existsSync(abs) ? realpathSync(abs) : abs).replace(/\\/g, "/");
  if (file.startsWith("../")) return undefined;
  const l = await load();
  if (!l.repo.files.includes(file)) return undefined;
  const key = `hook:${input.session_id ?? "-"}:${file}:${l.head}`;
  if (cache.get(key, 86_400)) return undefined;
  const text = hookText(l, file);
  if (!text) return undefined;
  cache.set(key, 1);
  return JSON.stringify({ hookSpecificOutput: { hookEventName: input.hook_event_name ?? "PostToolUse", additionalContext: text } });
}

export const HOOK_COMMAND = "npx -y prodtruth hook";

/** Adds the hook to .claude/settings.json (after Read, before Edit and Write), keeping everything else there. */
export function installHook(root: string, command = HOOK_COMMAND): { path: string; added: boolean } {
  const path = join(root, ".claude", "settings.json");
  let settings: { hooks?: Record<string, { matcher?: string; hooks?: { type: string; command?: string }[] }[]> } & Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      settings = JSON.parse(readFileSync(path, "utf8")) as typeof settings;
    } catch (err) {
      throw new Error(`${path} isn't valid JSON (${(err as Error).message}); fix it, then run this again.`);
    }
  }
  const hooks = (settings.hooks ??= {});
  const has = Object.values(hooks).some((list) => list.some((m) => m.hooks?.some((h) => h.command?.includes("prodtruth") && h.command.includes("hook"))));
  if (has) return { path, added: false };
  const entry = (matcher: string) => ({ matcher, hooks: [{ type: "command", command, timeout: 30 }] });
  (hooks.PostToolUse ??= []).push(entry("Read"));
  (hooks.PreToolUse ??= []).push(entry("Edit|Write"));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`);
  return { path, added: true };
}
