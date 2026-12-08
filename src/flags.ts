/** SF5: code behind feature flags that are off in production, so "no calls" isn't read as dead. */
import { execFileSync } from "node:child_process";
import { symbolAt, type Symbol } from "./symbols.js";
import { symbolId, type Quiet } from "./facts.js";
import type { Repo } from "./map.js";
import { SourceError } from "./observations.js";

/**
 * Flag states from an export: {"key": false}, {"flags": {"key": {"on": false}}}, LaunchDarkly-style {"key": {"on": false}},
 * Unleash-style {"features": [{"name": "key", "enabled": false}]}, or a list of {key|name, on|enabled}.
 */
export function parseFlags(text: string, name: string): Map<string, boolean> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new SourceError(`${name} isn't valid JSON: ${(err as Error).message}`);
  }
  const out = new Map<string, boolean>();
  const state = (v: unknown): boolean | undefined => {
    if (typeof v === "boolean") return v;
    if (v === "on" || v === "off") return v === "on";
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      for (const k of ["on", "enabled", "value", "defaultValue"]) if (typeof o[k] === "boolean") return o[k] as boolean;
    }
    return undefined;
  };
  const list = (items: unknown[]) => {
    for (const it of items) {
      if (!it || typeof it !== "object") continue;
      const o = it as Record<string, unknown>;
      const key = typeof o.key === "string" ? o.key : typeof o.name === "string" ? o.name : undefined;
      const s = state(o);
      if (key && s !== undefined) out.set(key, s);
    }
  };
  if (Array.isArray(raw)) list(raw);
  else if (raw && typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    if (Array.isArray(o.features)) list(o.features);
    else if (Array.isArray(o.flags)) list(o.flags);
    else
      for (const [k, v] of Object.entries(o.flags && typeof o.flags === "object" ? (o.flags as object) : o)) {
        const s = state(v);
        if (s !== undefined) out.set(k, s);
      }
  }
  if (!out.size) throw new SourceError(`${name}: no flags found. Use {"flag-key": true|false} or a LaunchDarkly/Unleash export.`);
  return out;
}

const indent = (line: string) => /^\s*/.exec(line)![0].replace(/\t/g, "  ").length;

/**
 * Functions gated by an off flag: those called on the line that checks the flag or in the block under it, and the
 * function containing the check when the check guards its first lines ("if (!flags.on('x')) return").
 * Flags are found as quoted string literals in tracked files.
 */
export function flaggedOff(root: string, repo: Repo, flags: Map<string, boolean>, source: string, names: Map<string, Symbol[]>): Map<string, Quiet> {
  const out = new Map<string, Quiet>();
  const off = [...flags].filter(([, on]) => !on).map(([k]) => k);
  if (!off.length) return out;
  let hits: string[] = [];
  try {
    hits = execFileSync("git", ["grep", "-n", "-I", "-F", ...off.flatMap((k) => ["-e", k])], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean);
  } catch {
    return out;
  }
  const lines = new Map<string, string[]>();
  for (const hit of hits) {
    const m = /^(.+?):(\d+):(.*)$/.exec(hit);
    if (!m) continue;
    const [, file, n, text] = m as unknown as [string, string, string, string];
    const key = off.find((k) => new RegExp(`[\`'"]${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\`'"]`).test(text));
    if (!key || !repo.files.includes(file)) continue;
    const why = `flag "${key}" is off in ${source}`;
    let src = lines.get(file);
    if (!src) {
      try {
        src = execFileSync("git", ["show", `HEAD:${file}`], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).split("\n");
      } catch {
        continue;
      }
      lines.set(file, src);
    }
    const at = Number(n);
    // The flag line and the block under it (deeper indentation), at most 30 lines.
    const block = [src[at - 1] ?? ""];
    for (let i = at; i < Math.min(src.length, at + 30) && (src[i]!.trim() === "" || indent(src[i]!) > indent(src[at - 1] ?? "")); i++) block.push(src[i]!);
    const syms = repo.symbols(file);
    for (const call of block.join("\n").matchAll(/([A-Za-z_]\w*)\s*\(/g)) {
      const name = call[1]!;
      const local = syms.filter((s) => s.name === name);
      const found = local.length ? local : (names.get(name) ?? []).length === 1 ? names.get(name)! : [];
      for (const s of found) if (!out.has(symbolId(s))) out.set(symbolId(s), { label: "flag-off", why });
    }
    const owner = symbolAt(syms, at);
    // An early-exit guard on the negated flag: if (!flags.isOn("x")) return;
    if (owner && at - owner.start <= 3 && /!\s*[\w.$]+\(\s*[`'"]/.test(src[at - 1] ?? "") && /\breturn\b|\bthrow\b/.test(block.join("\n")) && !out.has(symbolId(owner))) out.set(symbolId(owner), { label: "flag-off", why });
  }
  return out;
}
