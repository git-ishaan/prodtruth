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
