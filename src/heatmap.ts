/** N2: a self-contained HTML treemap of the code production runs: files and functions sized by lines, colored by traffic. */
import type { Loaded } from "./engine.js";
import { symbolId, type Facts } from "./facts.js";
import type { Symbol } from "./symbols.js";

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Squarified treemap layout (Bruls et al.), as in neverread. */
function squarify<T extends { size: number }>(items: T[], box: Box): (T & Box)[] {
  const out: (T & Box)[] = [];
  const total = items.reduce((s, i) => s + i.size, 0);
  if (total <= 0 || box.w <= 0 || box.h <= 0) return out;
  const scale = (box.w * box.h) / total;
  const queue = [...items].sort((a, b) => b.size - a.size).map((i) => ({ item: i, area: i.size * scale }));
  let { x, y, w, h } = box;
  while (queue.length > 0) {
    const short = Math.min(w, h);
    const row: typeof queue = [];
    const worst = (r: typeof queue) => {
      const sum = r.reduce((s, a) => s + a.area, 0);
      const max = Math.max(...r.map((a) => a.area));
      const min = Math.min(...r.map((a) => a.area));
      return Math.max((short * short * max) / (sum * sum), (sum * sum) / (short * short * min));
    };
    while (queue.length > 0 && (row.length === 0 || worst([...row, queue[0]!]) <= worst(row))) row.push(queue.shift()!);
    const sum = row.reduce((s, a) => s + a.area, 0);
    const thick = sum / short;
    let offset = 0;
    for (const a of row) {
      const len = a.area / thick;
      out.push(w >= h ? { ...a.item, x, y: y + offset, w: thick, h: len } : { ...a.item, x: x + offset, y, w: len, h: thick });
      offset += len;
    }
    if (w >= h) (x += thick), (w -= thick);
    else (y += thick), (h -= thick);
  }
  return out;
}

/**
 * Heat fills on the #0d1117 page: one orange hue from dim to bright for traffic, blue for quiet on purpose (scheduled or
 * flagged off), neutral gray with a hatch for no calls. Checked with the dataviz palette validator (dark mode): adjacent
 * OKLab ΔE ≥ 18 under deuteranopia, protanopia and tritanopia; the brightest step sits above the lightness band on
 * purpose (hottest = brightest). Error-prone functions also get a red outline and a ⚠ in their label, never color alone.
 */
export const HEAT = { none: "#30363d", quiet: "#4d8fe0", low: "#8f4f14", mid: "#e0821f", hot: "#ffcf8a", error: "#ff7b72" } as const;

type State = "hot" | "mid" | "low" | "quiet" | "none";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const n = (x: number) => Math.round(x).toLocaleString("en-US");

interface Cell {
  sym: Symbol;
  f: Facts | undefined;
  state: State;
  error: boolean;
  size: number;
}

export interface Heatmap {
  html: string;
  files: number;
  functions: number;
  /** Share of function lines in traced files that ran in the window. */
  ranShare: number;
}

export function renderHeatmap(l: Loaded, title = "prodtruth"): Heatmap {
  const all = [...l.facts.values()];
  const traced = [...new Set(all.filter((f) => f.calls).map((f) => f.file))].sort();
  const running = all.filter((f) => f.calls && f.calls.total > 0).map((f) => f.calls!.perMinute).sort((a, b) => a - b);
  const median = running[Math.floor(running.length / 2)] ?? 0;
  const groups = traced.map((file) => {
    const syms = l.repo.symbols(file);
    const outer = syms.filter((s) => !syms.some((p) => p !== s && p.start <= s.start && s.end <= p.end && (p.start !== s.start || p.end !== s.end)));
    const cells: Cell[] = outer.map((sym) => {
      const f = l.facts.get(symbolId(sym));
      const state: State = f?.labels.includes("hot") ? "hot" : f?.calls?.total ? (f.calls.perMinute >= median ? "mid" : "low") : f?.quiet ? "quiet" : "none";
      return { sym, f, state, error: Boolean(f?.labels.includes("error-prone")), size: sym.end - sym.start + 1 };
    });
    return { file, cells, size: cells.reduce((s, c) => s + c.size, 0) };
  });
  const cells = groups.flatMap((g) => g.cells);
  const lines = cells.reduce((s, c) => s + c.size, 0);
  const ranLines = cells.filter((c) => c.state === "hot" || c.state === "mid" || c.state === "low").reduce((s, c) => s + c.size, 0);
  const ranShare = lines ? ranLines / lines : 0;
  const count = (st: State) => cells.filter((c) => c.state === st).length;
  const W = 1200;
  const H = Math.max(420, Math.min(900, Math.round(Math.sqrt(lines) * 28)));
  const rects: string[] = [];
  for (const g of squarify(groups.filter((x) => x.size > 0), { x: 0, y: 0, w: W, h: H })) {
    const pad = 2;
    const head = g.h > 40 && g.w > 60 ? 16 : 0;
    rects.push(`<g><rect x="${g.x.toFixed(1)}" y="${g.y.toFixed(1)}" width="${g.w.toFixed(1)}" height="${g.h.toFixed(1)}" class="file"/>${head ? `<text x="${(g.x + 5).toFixed(1)}" y="${(g.y + 12).toFixed(1)}" class="fl">${esc(clip(g.file, g.w - 10, 6.2))}</text>` : ""}</g>`);
    for (const c of squarify(g.cells, { x: g.x + pad, y: g.y + head + pad, w: g.w - pad * 2, h: g.h - head - pad * 2 })) {
      const f = c.f;
      const tip = [
        `${c.sym.file}#${c.sym.qualified} (lines ${c.sym.start}–${c.sym.end})`,
        f?.calls ? `${n(f.calls.perMinute)} calls/min (${n(f.calls.total)} total)` : c.state === "quiet" ? `quiet on purpose: ${f!.quiet}` : "no calls in the window",
        f?.errors ? `${f.errors.rate !== undefined ? `${(f.errors.rate * 100).toFixed(2)}% errors` : `${n(f.errors.perDay)} errors/day`}` : "",
        f?.latency?.p95ms !== undefined ? `p95 ${f.latency.p95ms} ms` : "",
      ].filter(Boolean).join("\n");
      const label = c.w > 34 && c.h > 14 ? `<text x="${(c.x + 4).toFixed(1)}" y="${(c.y + 12).toFixed(1)}" class="${c.state === "hot" || c.state === "mid" || c.state === "quiet" ? "ink-dark" : "ink-light"}">${esc(clip(`${c.error ? "⚠ " : ""}${c.sym.qualified}`, c.w - 8, 6.6))}</text>` : "";
      rects.push(`<g class="fn" tabindex="0"><title>${esc(tip)}</title><rect x="${(c.x + 1).toFixed(1)}" y="${(c.y + 1).toFixed(1)}" width="${Math.max(0, c.w - 2).toFixed(1)}" height="${Math.max(0, c.h - 2).toFixed(1)}" rx="3" fill="${c.state === "none" ? "url(#hatch)" : HEAT[c.state]}"${c.error ? ` stroke="${HEAT.error}" stroke-width="2"` : ""}/>${label}</g>`);
    }
  }
  const rows = groups
    .flatMap((g) => g.cells.map((c) => ({ g, c })))
    .sort((a, b) => (b.c.f?.calls?.total ?? -1) - (a.c.f?.calls?.total ?? -1))
    .map(({ c }) => `<tr><td><code>${esc(`${c.sym.file}#${c.sym.qualified}`)}</code></td><td>${c.state === "hot" ? "🔥 hot" : c.state === "mid" || c.state === "low" ? "runs" : c.state === "quiet" ? (c.f?.labels.includes("scheduled") ? "⏰ scheduled" : "🚩 flag off") : "💤 no calls"}${c.error ? " · ⚠ error-prone" : ""}</td><td class="num">${c.f?.calls ? n(c.f.calls.perMinute) : "—"}</td><td class="num">${c.f?.errors?.rate !== undefined ? `${(c.f.errors.rate * 100).toFixed(2)}%` : c.f?.errors ? `${n(c.f.errors.perDay)}/day` : "—"}</td><td class="num">${c.size}</td></tr>`)
    .join("");
  const window = l.window ? `${l.window.start.slice(0, 10)} to ${l.window.end.slice(0, 10)}` : "no data";
  const key = (fill: string, text: string) => `<span><span class="sw" style="background:${fill}"></span>${text}</span>`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · production heatmap</title>
<style>
:root{color-scheme:dark}
body{margin:0;background:#0d1117;color:#e6edf3;font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1240px;margin:0 auto;padding:28px 20px 48px}
h1{font-size:22px;margin:0 0 4px;letter-spacing:-.01em}
.muted{color:#8b949e}
.stats{display:flex;flex-wrap:wrap;gap:28px;margin:18px 0}
.stat b{display:block;font-size:28px;font-variant-numeric:tabular-nums;letter-spacing:-.02em}
svg{display:block;width:100%;height:auto;margin-top:8px}
.file{fill:#161b22;stroke:#0d1117;stroke-width:2}
.fl{fill:#8b949e;font:600 11px ui-monospace,SFMono-Regular,Menlo,monospace}
.fn text{font:11px ui-monospace,SFMono-Regular,Menlo,monospace;pointer-events:none}
.ink-dark{fill:#0d1117}.ink-light{fill:#e6edf3}
.fn:hover rect,.fn:focus rect{stroke:#e6edf3;stroke-width:2;outline:none}
.key{margin:10px 0 0;display:flex;flex-wrap:wrap;gap:6px 16px;align-items:center}
.sw{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:6px;vertical-align:-1px}
details{margin-top:24px}summary{cursor:pointer;color:#8b949e}
table{border-collapse:collapse;width:100%;margin-top:10px;font-size:13px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid #21262d}th{color:#8b949e;font-weight:600}
.num{text-align:right;font-variant-numeric:tabular-nums}
code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace}
footer{margin-top:28px;font-size:12px}a{color:#58a6ff}
</style></head><body><main>
<h1>${esc(title)}: what runs in production</h1>
<div class="muted">${window} · ${traced.length} traced file${traced.length === 1 ? "" : "s"}, ${cells.length} functions · head ${l.head.slice(0, 7)}</div>
<div class="stats">
<div class="stat"><b>${Math.round(ranShare * 100)}%</b><span class="muted">of function code ran</span></div>
<div class="stat"><b>${count("hot")}</b><span class="muted">🔥 hot paths</span></div>
<div class="stat"><b>${cells.filter((c) => c.error).length}</b><span class="muted">⚠ error-prone</span></div>
<div class="stat"><b>${count("none")}</b><span class="muted">💤 no calls (${n(cells.filter((c) => c.state === "none").reduce((s, c) => s + c.size, 0))} lines)</span></div>
<div class="stat"><b>${count("quiet")}</b><span class="muted">⏰ scheduled or 🚩 flagged off</span></div>
</div>
<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Treemap of ${cells.length} functions in ${traced.length} files, colored by production traffic">
<defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="${HEAT.none}"/><line x1="0" y1="0" x2="0" y2="6" stroke="#484f58" stroke-width="2"/></pattern></defs>
${rects.join("\n")}
</svg>
<div class="key muted">${key(HEAT.hot, "hot path")}${key(HEAT.mid, "runs, busier half")}${key(HEAT.low, "runs, quieter half")}${key(HEAT.quiet, "scheduled or behind an off flag")}${key(`repeating-linear-gradient(45deg,#484f58 0 2px,${HEAT.none} 2px 5px)`, "no calls in the window")}<span><span class="sw" style="border:2px solid ${HEAT.error};width:9px;height:9px"></span>⚠ error-prone</span></div>
<p class="muted">Each box is a function, sized by its lines and grouped by file. Hover or focus a box for its numbers. No calls in the window isn't proof code is unused: cron jobs, rare paths and unsampled services can still run it.</p>
<details><summary>All ${cells.length} functions as a table</summary><table><thead><tr><th>Function</th><th>State</th><th class="num">Calls/min</th><th class="num">Errors</th><th class="num">Lines</th></tr></thead><tbody>${rows}</tbody></table></details>
<footer class="muted">Made with <a href="https://github.com/git-ishaan/prodtruth">prodtruth</a> from the team's own telemetry. Nothing in this file is sent anywhere.</footer>
</main></body></html>
`;
  return { html, files: traced.length, functions: cells.length, ranShare };
}

/** Shortens text to fit a width, given an average character width. */
function clip(s: string, width: number, charW: number): string {
  const max = Math.floor(width / charW);
  if (max < 3) return "";
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`;
}
