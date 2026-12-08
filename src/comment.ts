/** F8: the pull request comment: hot and error-prone functions the diff touches. */
import type { Impact } from "./engine.js";
import type { Facts } from "./facts.js";

export const MARKER = "<!-- prodtruth:pr-impact -->";

const n = (x: number) => Math.round(x).toLocaleString("en-US");

function row(f: Facts & { change: string }): string {
  const calls = f.calls ? `${n(f.calls.perMinute)}/min` : "—";
  const errors = f.errors ? (f.errors.rate !== undefined ? `${(f.errors.rate * 100).toFixed(2)}%` : `${n(f.errors.perDay)}/day`) : "—";
  const drift = f.release?.fileChanged ? " (file changed since that release)" : "";
  return `| \`${f.symbol}\` | ${f.change} | ${f.labels.join(", ") || "—"} | ${calls} | ${errors} | ${f.dataWindow}${drift} |`;
}

/** Markdown for the PR comment, or undefined when the diff touches nothing hot or error-prone. */
export function renderComment(impact: Impact, opts: { always?: boolean } = {}): string | undefined {
  const flagged = impact.touched.filter((t) => t.labels.includes("hot") || t.labels.includes("error-prone"));
  const removedUnobserved = impact.touched.filter((t) => t.change === "removed" && t.labels.includes("unobserved"));
  if (!flagged.length && !removedUnobserved.length && !opts.always) return undefined;
  const parts = (k: number, word: string) => `${k} ${word}${k === 1 ? "" : "s"}`;
  const head = flagged.length || removedUnobserved.length
    ? `This PR touches ${[impact.hot.length ? parts(impact.hot.length, "hot path") : "", impact.errorProne.length ? parts(impact.errorProne.length, "error-prone function") : ""].filter(Boolean).join(" and ") || "no hot or error-prone code"}.`
    : "This PR touches no hot or error-prone functions.";
  const lines = [MARKER, `**prodtruth:** ${head}`, ""];
  if (flagged.length) {
    lines.push("| Function | Change | Labels | Calls | Errors | Data window |", "|---|---|---|---|---|---|", ...flagged.map(row), "");
    for (const f of flagged) if (f.errors?.topIssues.length) lines.push(`Top issues for \`${f.symbol}\`: ${f.errors.topIssues.slice(0, 3).map((i) => (i.url ? `[${i.title}](${i.url})` : i.title)).join(" · ")}`);
  }
  if (removedUnobserved.length) lines.push("", `Removes ${parts(removedUnobserved.length, "function")} with no calls in the window (${removedUnobserved.map((f) => `\`${f.symbol}\``).join(", ")}). Unobserved isn't unused: check scheduled jobs and rare paths before merging.`);
  lines.push("", `<sub>${impact.touched.length} function${impact.touched.length === 1 ? "" : "s"} changed in total · facts from the team's telemetry · [prodtruth](https://github.com/git-ishaan/prodtruth)</sub>`);
  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}

/** Escapes a GitHub workflow command's message (%, CR, LF) or property (also : and ,). */
const wfEsc = (s: string, prop = false) => {
  const out = s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
  return prop ? out.replace(/:/g, "%3A").replace(/,/g, "%2C") : out;
};

/**
 * N4: GitHub Actions workflow commands that put the facts on the changed lines of the PR diff. Hot paths are notices,
 * error-prone functions and deletions of code production still runs are warnings. GitHub shows at most 10 of each per
 * step, so the most important come first.
 */
export function renderAnnotations(impact: Impact): string[] {
  const score = (f: Impact["touched"][number]) => (f.change === "removed" && f.calls ? 4 : 0) + (f.labels.includes("error-prone") ? 2 : 0) + (f.labels.includes("hot") ? 1 : 0);
  const flagged = impact.touched.filter((f) => score(f) > 0 || (f.change === "removed" && f.labels.includes("unobserved"))).sort((a, b) => score(b) - score(a) || (b.calls?.total ?? 0) - (a.calls?.total ?? 0));
  return flagged.map((f) => {
    const calls = f.calls ? `${n(f.calls.perMinute)} calls/min` : "";
    const errors = f.errors ? (f.errors.rate !== undefined ? `${(f.errors.rate * 100).toFixed(2)}% errors` : `${n(f.errors.perDay)} errors/day`) : "";
    const level = score(f) >= 2 ? "warning" : "notice";
    const what = f.change === "removed" ? (f.calls ? "deletes a function production still runs" : "deletes a function with no calls in the window") : [f.labels.includes("hot") ? "hot path" : "", f.labels.includes("error-prone") ? "error-prone" : ""].filter(Boolean).join(", ");
    const title = `prodtruth: ${what}`;
    const msg = [`${f.name}: ${[calls, errors, f.latency?.p95ms !== undefined ? `p95 ${f.latency.p95ms} ms` : ""].filter(Boolean).join(" · ") || "no calls"}`, `${f.dataWindow}${f.release?.fileChanged ? " (file changed since that release)" : ""}`, f.guidance].join("\n");
    const loc = f.change === "removed" ? `file=${wfEsc(f.file, true)}` : `file=${wfEsc(f.file, true)},line=${f.changedLine ?? f.lines[0]}`;
    return `::${level} ${loc},title=${wfEsc(title, true)}::${wfEsc(msg)}`;
  });
}
