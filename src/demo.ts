/** N1: `prodtruth demo` builds a small payments service with made-up telemetry, so prodtruth can be tried with no setup. */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const W = "2026-11-24T00:00:00Z";
const E = "2026-12-08T00:00:00Z";

/** The demo repository. Nothing here is real production data. */
export const DEMO_FILES: Record<string, string> = {
  "README.md": "# payments (prodtruth demo)\n\nA small payments service with 14 days of made-up span statistics in `telemetry/spans.csv`. Nothing here is real.\n",
  "src/app/api/checkout/route.ts": `import { chargeCard } from "../../../billing/charge";
import { applyDiscounts } from "../../../billing/pricing";

export async function POST(req: Request): Promise<Response> {
  const { customer, cart } = await req.json();
  const total = applyDiscounts(cart.total, cart.code);
  const id = await chargeCard(customer, total);
  return Response.json({ id });
}
`,
  "src/billing/charge.ts": `import { provider } from "./provider";
import { recordEntry } from "./ledger";

export async function chargeCard(customer: string, cents: number): Promise<string> {
  const res = await provider.charge(customer, cents);
  if (!res.ok) throw new Error("charge failed");
  recordEntry(res.id, cents);
  return res.id;
}

export async function refund(id: string): Promise<void> {
  await provider.refund(id);
}
`,
  "src/billing/provider.ts": `export const provider = {
  async charge(customer: string, cents: number) {
    return { ok: cents > 0, id: \`ch_\${customer}_\${cents}\` };
  },
  async refund(id: string) {
    return { ok: Boolean(id) };
  },
};
`,
  "src/billing/webhooks.ts": `import { refund } from "./charge";
import { recordEntry } from "./ledger";

export async function handlePaymentEvent(event: { type: string; id: string; amount: number }): Promise<void> {
  if (event.type === "charge.refunded") await refund(event.id);
  recordEntry(event.id, -event.amount);
}
`,
  "src/billing/pricing.ts": `import { flags } from "../flags";

export function applyDiscounts(total: number, code?: string): number {
  if (flags.isOn("legacy-discount")) return legacyDiscount(total, code);
  return code === "WELCOME10" ? Math.round(total * 0.9) : total;
}

export function legacyDiscount(total: number, code?: string): number {
  const table: Record<string, number> = { SPRING: 0.85, VIP: 0.8 };
  return Math.round(total * (code ? (table[code] ?? 1) : 1));
}
`,
  "src/billing/ledger.ts": `import { formatMoney } from "./format";

const entries: { id: string; cents: number }[] = [];

export function recordEntry(id: string, cents: number): void {
  entries.push({ id, cents });
  console.log(\`ledger \${id} \${formatMoney(cents)}\`);
}

export function exportLedger(): string {
  const rows = entries.map((e) => \`\${e.id},\${e.cents}\`);
  return ["id,cents", ...rows].join("\\n");
}
`,
  "src/billing/format.ts": `export function formatMoney(cents: number): string {
  return \`$\${(cents / 100).toFixed(2)}\`;
}

export function formatCentsOld(cents: number): string {
  const dollars = Math.floor(cents / 100);
  const rest = String(cents % 100).padStart(2, "0");
  return "USD " + dollars + "." + rest;
}
`,
  "src/flags.ts": `export const flags = {
  isOn(key: string): boolean {
    return process.env[\`FLAG_\${key.toUpperCase()}\`] === "1";
  },
};
`,
  "deploy/ledger-cronjob.yaml": `apiVersion: batch/v1
kind: CronJob
metadata:
  name: ledger-export
spec:
  schedule: "0 3 1 * *"
  jobTemplate:
    spec:
      template:
        spec:
          containers:
            - name: export
              image: ghcr.io/acme/payments:1.4.0
              command: ["npx", "tsx", "src/billing/ledger.ts", "exportLedger"]
          restartPolicy: OnFailure
`,
  "flags/production.json": `{ "legacy-discount": false, "new-checkout": true }\n`,
  "telemetry/spans.csv": [
    "file,function,calls,errors,p50ms,p95ms,windowStart,windowEnd,release",
    `/app/src/app/api/checkout/route.ts,POST,30240000,63500,140,520,${W},${E},v1.4.0`,
    `/app/src/billing/charge.ts,chargeCard,30240000,63500,95,410,${W},${E},v1.4.0`,
    `/app/src/billing/charge.ts,refund,90720,0,60,180,${W},${E},v1.4.0`,
    `/app/src/billing/webhooks.ts,handlePaymentEvent,26006400,1300,12,48,${W},${E},v1.4.0`,
    `/app/src/billing/pricing.ts,applyDiscounts,30240000,0,0.1,0.4,${W},${E},v1.4.0`,
    `/app/src/billing/ledger.ts,recordEntry,56246400,0,0.2,1.1,${W},${E},v1.4.0`,
    `/app/src/billing/format.ts,formatMoney,56246400,0,0.1,0.2,${W},${E},v1.4.0`,
    "",
  ].join("\n"),
  "prodtruth.json": `${JSON.stringify({ import: ["telemetry/spans.csv"], pathMap: [{ from: "/app/", to: "" }], flags: "flags/production.json", windowDays: 14 }, null, 2)}\n`,
};

/** The day the demo's telemetry ends; the demo's clock is set to it so the facts read the same every time. */
export const DEMO_NOW = new Date(E);

/** Writes the demo repository into `dir` (empty or new) as a git repository, tagged with the release the telemetry names. */
export function createDemo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const [path, text] of Object.entries(DEMO_FILES)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("-c", "user.name=prodtruth demo", "-c", "user.email=demo@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "payments 1.4.0");
  git("tag", "v1.4.0");
}
