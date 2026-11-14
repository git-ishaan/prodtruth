/** A local SQLite cache for backend query results (aggregates only), with a TTL. */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

/** node:sqlite prints an "experimental" warning on some Node versions; only that warning is filtered. */
function open(path: string): DatabaseSync {
  const original = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    if (/SQLite/i.test(typeof w === "string" ? w : w.message)) return;
    (original as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    return new DatabaseSync(path);
  } finally {
    process.emitWarning = original;
  }
}

/** Where a repository's cache lives: outside the repository, so prodtruth never adds files to it. */
export function cachePath(root: string, env: NodeJS.ProcessEnv): string {
  const base = env.PRODTRUTH_CACHE_DIR ?? join(env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "prodtruth");
  mkdirSync(base, { recursive: true });
  return join(base, `${createHash("sha1").update(root).digest("hex").slice(0, 16)}.db`);
}

export class Cache {
  private db: DatabaseSync;
  constructor(path: string, private now: () => number = Date.now) {
    this.db = open(path);
    this.db.exec("CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY, created INTEGER NOT NULL, value TEXT NOT NULL)");
  }

  /** The cached value if it's younger than ttlSeconds. */
  get<T>(key: string, ttlSeconds: number): { value: T; ageSeconds: number } | undefined {
    const row = this.db.prepare("SELECT created, value FROM entries WHERE key = ?").get(key) as { created: number; value: string } | undefined;
    if (!row) return undefined;
    const age = (this.now() - row.created) / 1000;
    if (age >= ttlSeconds) return undefined;
    return { value: JSON.parse(row.value) as T, ageSeconds: Math.round(age) };
  }

  set(key: string, value: unknown) {
    this.db.prepare("INSERT OR REPLACE INTO entries (key, created, value) VALUES (?, ?, ?)").run(key, this.now(), JSON.stringify(value));
  }

  close() {
    this.db.close();
  }
}

/** A cache key from a source's settings; secrets never appear in settings (only env var names). */
export const cacheKey = (source: string, settings: unknown, window: string) => createHash("sha256").update(JSON.stringify([source, settings, window])).digest("hex");
