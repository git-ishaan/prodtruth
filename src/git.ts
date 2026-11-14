/** Git facts prodtruth needs: tracked files, file contents at a revision, drift since a release, changed lines. */
import { execFileSync } from "node:child_process";
import type { Drift } from "./facts.js";

const git = (root: string, args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

export class GitError extends Error {}

export function repoRoot(cwd: string): string {
  try {
    return git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  } catch {
    throw new GitError("Not inside a git repository. prodtruth maps telemetry to the code in a repository; run it there.");
  }
}

export const trackedFiles = (root: string, rev?: string): string[] => (rev ? git(root, ["ls-tree", "-r", "--name-only", "-z", rev]) : git(root, ["ls-files", "-z"])).split("\0").filter(Boolean);

export const fileAt = (root: string, rev: string, file: string): string => git(root, ["show", `${rev}:${file}`]);

export const head = (root: string): string => git(root, ["rev-parse", "HEAD"]).trim();

/** Version drift between the release the telemetry came from and HEAD. */
export function driftFor(root: string): (release: string, file: string) => Drift {
  const memo = new Map<string, { commits?: number; changed?: Set<string>; note?: string }>();
  return (release, file) => {
    let d = memo.get(release);
    if (!d) {
      try {
        const sha = git(root, ["rev-parse", "--verify", "--quiet", `${release}^{commit}`]).trim();
        const commits = Number(git(root, ["rev-list", "--count", `${sha}..HEAD`]).trim());
        const changed = new Set(git(root, ["diff", "--name-only", "-z", sha, "HEAD"]).split("\0").filter(Boolean));
        d = { commits, changed };
      } catch {
        d = { note: `release ${release} isn't a commit or tag in this repository, so drift is unknown` };
      }
      memo.set(release, d);
    }
    if (d.note) return { release, note: d.note };
    const fileChanged = d.changed!.has(file);
    return { release, headDriftCommits: d.commits!, fileChanged, ...(d.commits ? { note: `${d.commits} commit${d.commits === 1 ? "" : "s"} since this release${fileChanged ? "; this file changed since then, so the facts may describe older code" : "; this file is unchanged"}` } : {}) };
  };
}

export interface Changed {
  /** File on the new side (or old side for deletions). */
  file: string;
  oldFile: string;
  /** Changed line ranges on the new side, 1-based inclusive. */
  added: [number, number][];
  /** Removed line ranges on the old side. */
  removed: [number, number][];
}

/** Line ranges changed between base and head (head defaults to the working tree's HEAD). */
export function changedLines(root: string, base: string, headRev = "HEAD"): Changed[] {
  let diff: string;
  try {
    diff = git(root, ["diff", "--no-color", "--no-ext-diff", "-U0", "--find-renames", `${base}...${headRev}`]);
  } catch (err) {
    throw new GitError(`git diff ${base}...${headRev} failed: ${((err as { stderr?: string }).stderr ?? "").trim() || (err as Error).message}. Is "${base}" fetched?`);
  }
  const out: Changed[] = [];
  let cur: Changed | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      cur = { file: "", oldFile: "", added: [], removed: [] };
      out.push(cur);
    } else if (cur && line.startsWith("--- ")) cur.oldFile = line === "--- /dev/null" ? "" : line.slice(6);
    else if (cur && line.startsWith("+++ ")) cur.file = line === "+++ /dev/null" ? "" : line.slice(6);
    else if (cur) {
      const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!h) continue;
      const [os, oc, ns, nc] = [Number(h[1]), h[2] === undefined ? 1 : Number(h[2]), Number(h[3]), h[4] === undefined ? 1 : Number(h[4])];
      if (oc > 0) cur.removed.push([os, os + oc - 1]);
      if (nc > 0) cur.added.push([ns, ns + nc - 1]);
    }
  }
  return out.filter((c) => c.file || c.oldFile);
}
