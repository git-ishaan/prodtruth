/** Maps telemetry locations (deployed paths, qualified function names, bundled frames) to symbols in the current code. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Observation } from "./observations.js";
import { extractSymbols, langOf, symbolAt, type Symbol } from "./symbols.js";

export interface PathRule {
  from: string;
  to: string;
}

export interface Repo {
  root: string;
  /** Every tracked file, forward slashes. */
  files: string[];
  /** Lazily built symbols per file. */
  symbols(file: string): Symbol[];
}

export function repoIndex(root: string, files: string[], read: (f: string) => string = (f) => readFileSync(join(root, f), "utf8")): Repo {
  const cache = new Map<string, Symbol[]>();
  return {
    root,
    files,
    symbols(file) {
      let s = cache.get(file);
      if (!s) {
        try {
          s = extractSymbols(file, read(file));
        } catch {
          s = [];
        }
        cache.set(file, s);
      }
      return s;
    },
  };
}

/** Strips URL schemes and bundler prefixes: webpack:///./src/a.ts → src/a.ts. */
export function cleanPath(p: string): string {
  let s = p.replace(/\\/g, "/").trim();
  s = s.replace(/^webpack(?:-internal)?:\/\/\/?(?:\([^)]*\)\/)?/, "").replace(/^(?:app|file|vite|rollup):\/\/\/?/, "/");
  s = s.replace(/^https?:\/\/[^/]+/, "");
  s = s.replace(/[?#].*$/, "");
  s = s.replace(/^(\.\/)+/, "").replace(/^~\//, "");
  return s;
}

/**
 * The repository file a telemetry path refers to: exact match after path rules, else the file sharing the
 * longest unique path suffix (so /app/src/billing/charge.ts finds src/billing/charge.ts).
 */
export function mapFile(path: string, repo: Repo, rules: PathRule[] = []): { file?: string; reason?: string } {
  let p = cleanPath(path);
  for (const r of rules) if (p.startsWith(r.from)) p = r.to + p.slice(r.from.length);
  p = p.replace(/^\/+/, "");
  if (!p) return { reason: "no file path" };
  const set = repoSet(repo);
  if (set.has(p)) return { file: p };
  const parts = p.split("/");
  for (let k = parts.length - 1; k >= 1; k--) {
    const suffix = parts.slice(parts.length - k).join("/");
    const hits = suffixIndex(repo).get(suffix);
    if (hits?.length === 1) return { file: hits[0]! };
    if (hits && hits.length > 1) return { reason: `ambiguous: ${hits.length} files end with ${suffix} (add a pathMap rule)` };
  }
  return { reason: "file not in the repository" };
}

const setCache = new WeakMap<Repo, Set<string>>();
const repoSet = (r: Repo) => {
  let s = setCache.get(r);
  if (!s) setCache.set(r, (s = new Set(r.files)));
  return s;
};
const suffixCache = new WeakMap<Repo, Map<string, string[]>>();
function suffixIndex(r: Repo): Map<string, string[]> {
  let m = suffixCache.get(r);
  if (m) return m;
  m = new Map();
  for (const f of r.files) {
    const parts = f.split("/");
    for (let k = 1; k <= parts.length; k++) {
      const suf = parts.slice(parts.length - k).join("/");
      const list = m.get(suf);
      if (list) list.push(f);
      else m.set(suf, [f]);
    }
  }
  suffixCache.set(r, m);
  return m;
}

/** A Python module path (app.billing.charge) as a file path candidate. */
export const moduleToPath = (mod: string) => `${mod.replace(/\./g, "/")}.py`;

/**
 * Candidate names for a reported function, most specific first: "Owner.name" and "name".
 * Handles JS ("Object.<anonymous>", "async chargeCard", "exports.x", "x [as y]"), Go ("pkg.(*T).M.func1"),
 * Rust ("crate::mod::T::m", "<T as Trait>::m"), Java/Kotlin/Python qualified names and OTel code.function.name.
 */
export function functionCandidates(reported: string): { owner?: string; name?: string } {
  let s = reported.trim();
  s = s.replace(/\s*\[as [^\]]+\]$/, "").replace(/^(?:async|new|get|set|static)\s+/, "").replace(/\(.*\)$/, "");
  if (!s || /^(?:<anonymous>|Object\.<anonymous>|anonymous|\?|<module>|<lambda>|main\.init|init)$/.test(s)) return {};
  // Rust trait impls: <api::Service as api::Charge>::charge → Service.charge
  s = s.replace(/^<([\w:]+?)(?:<[^>]*>)? as [^>]+>::/, (_, t: string) => `${t.split("::").pop()}::`);
  // Go: github.com/acme/api/billing.(*Service).Charge.func1 → Service.Charge
  const go = /(?:^|[/.])\(\*?([A-Za-z_]\w*)\)\.([A-Za-z_]\w*)/.exec(s);
  if (go) return { owner: go[1]!, name: go[2]! };
  s = s.replace(/\.func\d+(?:\.\d+)*$/, "").replace(/\.gowrap\d+$/, "");
  if (s.includes("/")) s = s.slice(s.lastIndexOf("/") + 1);
  const parts = s.split(/::|\.|#|\\/).filter((x) => x && !/^(?:prototype|exports|module|<computed>|<anonymous>|Object|Function|Proxy)$/.test(x) && !/^\{closure/.test(x));
  if (!parts.length) return {};
  const name = parts.at(-1)!.replace(/\$\d+$/, "").replace(/^lambda\$(\w+)\$\d+$/, "$1");
  const owner = parts.length > 1 ? parts.at(-2) : undefined;
  // A lowercase "owner" in dotted names is usually a module or package, not a class: keep it only if it looks like a type.
  const ownerIsType = owner !== undefined && (/^_*[A-Z]/.test(owner) || reported.includes("::") || reported.includes("#"));
  return { name, ...(ownerIsType ? { owner } : {}) };
}

export interface Mapped {
  obs: Observation;
  file?: string;
  symbol?: Symbol;
  /** Why it couldn't be mapped. */
  reason?: string;
}

/** Maps one observation to a symbol in the current code. */
export function mapObservation(obs: Observation, repo: Repo, rules: PathRule[] = []): Mapped {
  const f = mapFile(obs.file, repo, rules);
  let file = f.file;
  if (!file && /^[\w.]+$/.test(obs.file) && !obs.file.includes("/")) file = mapFile(moduleToPath(obs.file), repo, rules).file;
  if (!file) return { obs, reason: f.reason ?? "file not in the repository" };
  const syms = repo.symbols(file);
  const { owner, name } = functionCandidates(obs.function);
  // A name defined more than once in the same scope (Python @overload stubs, redefinitions): the last one is what runs.
  const runs = (list: Symbol[]) => list.filter((s) => s.qualified === list.at(-1)!.qualified).length === list.length ? list.at(-1) : undefined;
  if (owner && name) {
    const q = syms.filter((s) => s.qualified === `${owner}.${name}`);
    if (q.length === 1 || (q.length > 1 && !obs.line)) return { obs, file, symbol: runs(q) ?? q[0]! };
    const at = q.find((s) => obs.line && s.start <= obs.line && obs.line <= s.end);
    if (at) return { obs, file, symbol: at };
  }
  let ambiguous = 0;
  if (name) {
    const bare = syms.filter((s) => s.name === name);
    if (bare.length === 1) return { obs, file, symbol: bare[0]! };
    if (bare.length > 1 && obs.line) {
      const at = bare.find((s) => s.start <= obs.line! && obs.line! <= s.end);
      if (at) return { obs, file, symbol: at };
    }
    if (bare.length > 1 && !obs.line) {
      const last = runs(bare);
      if (last) return { obs, file, symbol: last };
      // Go and V8 name methods with their type ("(*T).M", "Class.method"), so a bare name there is a top-level function.
      const lang = langOf(file);
      const top = bare.filter((s) => s.qualified === name);
      if (!owner && (lang === "go" || lang === "js") && top.length === 1) return { obs, file, symbol: top[0]! };
      ambiguous = bare.length;
    }
  }
  // Anonymous or renamed functions: the line number, if the frame has one.
  if (obs.line) {
    const at = symbolAt(syms, obs.line);
    if (at) return { obs, file, symbol: at };
  }
  if (ambiguous) return { obs, file, reason: `ambiguous: ${ambiguous} functions named ${name} in ${file}; a class-qualified name or a line number would pick one` };
  return { obs, file, reason: name ? `function ${obs.function} not found in ${file} (renamed or moved since that release?)` : `no function name${obs.line ? " and no function at that line" : ""}` };
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Decodes a source map's VLQ mappings into [genLine][segments of genCol, src, srcLine, srcCol]. */
export function decodeMappings(mappings: string): number[][][] {
  const lines: number[][][] = [];
  let src = 0;
  let srcLine = 0;
  let srcCol = 0;
  for (const line of mappings.split(";")) {
    const segs: number[][] = [];
    let genCol = 0;
    for (const seg of line.split(",")) {
      if (!seg) continue;
      const vals: number[] = [];
      let shift = 0;
      let value = 0;
      for (const ch of seg) {
        const d = B64.indexOf(ch);
        if (d < 0) throw new Error(`bad source map character ${ch}`);
        value += (d & 31) << shift;
        if (d & 32) shift += 5;
        else {
          vals.push(value & 1 ? -(value >>> 1) : value >>> 1);
          value = 0;
          shift = 0;
        }
      }
      genCol += vals[0]!;
      if (vals.length >= 4) {
        src += vals[1]!;
        srcLine += vals[2]!;
        srcCol += vals[3]!;
        segs.push([genCol, src, srcLine, srcCol]);
      }
    }
    lines.push(segs);
  }
  return lines;
}

export interface SourceMap {
  sources: string[];
  sourceRoot?: string;
  lines: number[][][];
}

export function loadSourceMap(path: string): SourceMap | undefined {
  if (!existsSync(path)) return undefined;
  const m = JSON.parse(readFileSync(path, "utf8")) as { sources: string[]; sourceRoot?: string; mappings: string };
  return { sources: m.sources, ...(m.sourceRoot ? { sourceRoot: m.sourceRoot } : {}), lines: decodeMappings(m.mappings) };
}

/** Original source and line for a 1-based line and column in the generated file. */
export function originalPosition(map: SourceMap, line: number, column: number): { source: string; line: number } | undefined {
  const segs = map.lines[line - 1];
  if (!segs?.length) return undefined;
  let best: number[] | undefined;
  for (const s of segs) if (s[0]! <= column - 1) best = s;
  best ??= segs[0];
  const source = (map.sourceRoot ? `${map.sourceRoot.replace(/\/$/, "")}/` : "") + map.sources[best![1]!]!;
  return { source, line: best![2]! + 1 };
}
