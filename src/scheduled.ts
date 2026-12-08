/** SF2: functions that run on a schedule (crontab, Kubernetes CronJob, GitHub Actions, Celery beat, Vercel, serverless), so "no calls" isn't read as dead. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { symbolId, type Quiet } from "./facts.js";
import { mapFile, moduleToPath, type PathRule, type Repo } from "./map.js";

export interface ScheduleEntry {
  /** The file that defines the schedule. */
  where: string;
  /** The cron expression (or "@daily", "rate(1 hour)"), when found. */
  schedule?: string;
  /** Command text, task names or paths that say what runs. */
  text: string;
}

const CRONTAB = /(?:^|\/)(?:crontab|cron\.d\/[^/]+|[^/]+\.cron(?:tab)?)$/i;
const CRON_LINE = /^\s*(@\w+|(?:\S+\s+){5})(.+)$/;
const EXT = ["", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".py", ".go", ".rb", ".rs", ".java", ".kt"];

/** Tracked files that might define schedules: crontabs by name, others by content (one git grep). */
function candidates(root: string, files: string[]): string[] {
  const byName = files.filter((f) => CRONTAB.test(f));
  let byContent: string[] = [];
  try {
    byContent = execFileSync("git", ["grep", "-l", "-I", "-E", "-e", "beat_schedule", "-e", "kind:[[:space:]]*CronJob", "-e", '"crons"', "-e", "schedule:"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean);
  } catch {
    // git grep exits 1 when nothing matches.
  }
  return [...new Set([...byName, ...byContent])];
}

const cronOf = (text: string) => /(?:schedule|cron):\s*["']?([^"'\n#]+?)["']?\s*(?:#.*)?$/m.exec(text)?.[1]?.trim();

/** Schedule entries in one file. */
export function parseSchedules(file: string, text: string): ScheduleEntry[] {
  const out: ScheduleEntry[] = [];
  if (CRONTAB.test(file)) {
    for (const line of text.split("\n")) {
      if (/^\s*(#|$)/.test(line) || /^\s*\w+=/.test(line)) continue;
      const m = CRON_LINE.exec(line);
      if (m) out.push({ where: file, schedule: m[1]!.trim(), text: m[2]!.trim() });
    }
    return out;
  }
  if (/\.ya?ml$/i.test(file)) {
    for (const doc of text.split(/^---\s*$/m)) {
      if (/kind:\s*CronJob/.test(doc)) out.push({ where: file, ...opt(cronOf(doc)), text: doc });
      else if (/(?:^|\n)on:[\s\S]*schedule:[\s\S]*cron:/.test(doc) && /(?:^|\/)\.github\/workflows\//.test(file)) out.push({ where: file, ...opt(cronOf(doc)), text: doc });
      else if (/handler:/.test(doc) && /schedule/.test(doc)) {
        // serverless.yml: each function block whose events include a schedule.
        const blocks = doc.split(/\n(?=\s*handler:)/);
        for (let i = 1; i < blocks.length; i++) {
          const block = blocks[i]!.split(/\n(?=\s{0,4}[\w-]+:\s*$)/)[0]!;
          const rate = /schedule:\s*["']?((?:rate|cron)\([^)]*\))/.exec(block)?.[1] ?? (/schedule/.test(block) ? "schedule" : undefined);
          if (rate) out.push({ where: file, schedule: rate, text: /handler:\s*(\S+)/.exec(block)![1]! });
        }
      }
    }
    return out;
  }
  if (/(?:^|\/)vercel\.json$/.test(file)) {
    try {
      const crons = (JSON.parse(text) as { crons?: { path?: string; schedule?: string }[] }).crons ?? [];
      for (const c of crons) {
        if (!c.path) continue;
        const p = c.path.replace(/^\/+/, "").replace(/[?#].*$/, "");
        // Next.js and Vercel functions: app/<p>/route.ts, pages/<p>.ts, or <p>.ts.
        out.push({ where: file, ...opt(c.schedule), text: [p, `app/${p}/route`, `src/app/${p}/route`, `pages/${p}`, `src/pages/${p}`].join(" ") });
      }
    } catch {
      // Not JSON we understand.
    }
    return out;
  }
  if (file.endsWith(".py") && text.includes("beat_schedule")) {
    for (const m of text.matchAll(/["']task["']\s*:\s*["']([\w.]+)["']/g)) out.push({ where: file, schedule: "celery beat", text: m[1]! });
  }
  return out;
}

const opt = (schedule: string | undefined) => (schedule ? { schedule } : {});

/** The repository file a command token names: a path, a Python module, module:function, or path/file.function. */
function resolveToken(token: string, repo: Repo, rules: PathRule[]): { file: string; fn?: string } | undefined {
  const file = (p: string) => {
    for (const ext of EXT) {
      const f = mapFile(p + ext, repo, rules).file;
      if (f) return f;
    }
    return undefined;
  };
  if (token.includes(":") && !token.includes("/")) {
    const [mod, fn] = token.split(":");
    const f = mod && /^[\w.]+$/.test(mod) ? file(moduleToPath(mod).replace(/\.py$/, "")) : undefined;
    return f ? { file: f, ...(fn && /^\w+$/.test(fn) ? { fn } : {}) } : undefined;
  }
  if (/[/\\]/.test(token) || /\.\w{1,4}$/.test(token)) {
    const direct = mapFile(token, repo, rules).file ?? (/\.\w+$/.test(token) ? undefined : file(token));
    if (direct) return { file: direct };
    // serverless handler: src/jobs/cleanup.run → src/jobs/cleanup.* and function run
    const m = /^(.+)\.(\w+)$/.exec(token);
    const f = m ? file(m[1]!) : undefined;
    if (f) return { file: f, fn: m![2]! };
    return undefined;
  }
  if (/^[A-Za-z_][\w]*(?:\.[A-Za-z_]\w*)+$/.test(token)) {
    const asModule = file(moduleToPath(token).replace(/\.py$/, ""));
    if (asModule) return { file: asModule };
    const i = token.lastIndexOf(".");
    const f = file(moduleToPath(token.slice(0, i)).replace(/\.py$/, ""));
    if (f) return { file: f, fn: token.slice(i + 1) };
  }
  return undefined;
}

/**
 * Functions the schedules run. A command that names a file and also mentions function names in it marks those
 * functions; a command that names only a file marks every function in it (a scheduled script).
 */
export function scheduledFunctions(root: string, repo: Repo, rules: PathRule[] = [], read: (f: string) => string = (f) => readFileSync(join(root, f), "utf8")): Map<string, Quiet> {
  const out = new Map<string, Quiet>();
  for (const where of candidates(root, repo.files)) {
    let text: string;
    try {
      text = read(where);
    } catch {
      continue;
    }
    for (const e of parseSchedules(where, text)) {
      const words = new Set(e.text.match(/[A-Za-z_]\w*/g) ?? []);
      const why = `${e.schedule ? `${e.schedule} in ` : ""}${e.where}`;
      for (const token of e.text.split(/[\s"'`,;()[\]{}=]+/).filter(Boolean)) {
        const r = resolveToken(token.replace(/^-+\w*=?/, (x) => (x.includes("=") ? "" : x)).replace(/^\.\//, ""), repo, rules);
        if (!r || r.file === where) continue;
        const syms = repo.symbols(r.file);
        const named = r.fn ? syms.filter((s) => s.name === r.fn) : syms.filter((s) => words.has(s.name));
        for (const s of named.length ? named : r.fn ? [] : syms) if (!out.has(symbolId(s))) out.set(symbolId(s), { label: "scheduled", why });
      }
    }
  }
  return out;
}
