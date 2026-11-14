import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A small service in three languages, as a git repository. */
export const SERVICE: Record<string, string> = {
  "src/billing/charge.ts": `import { provider } from "./provider";

export async function chargeCard(customer: string, cents: number): Promise<string> {
  const res = await provider.charge(customer, cents);
  if (!res.ok) throw new Error("charge failed");
  return res.id;
}

export function refund(id: string) {
  return provider.refund(id);
}

export const formatAmount = (cents: number): string => \`$\${(cents / 100).toFixed(2)}\`;

export class Invoices {
  private cache = new Map<string, string>();

  async render(id: string): Promise<string> {
    if (this.cache.has(id)) return this.cache.get(id)!;
    const html = "<h1>" + id + "</h1>";
    this.cache.set(id, html);
    return html;
  }

  legacyExport(id: string) {
    // Nobody calls this anymore... or does a monthly job?
    return id.toUpperCase();
  }
}
`,
  "src/billing/provider.ts": `export const provider = {
  charge: async (customer: string, cents: number) => ({ ok: cents > 0, id: customer + cents }),
  refund: async (id: string) => ({ ok: true, id }),
};

export function retryPolicy(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, 30000);
}
`,
  "src/api/routes.ts": `import { chargeCard } from "../billing/charge";

export async function handleCharge(body: { customer: string; cents: number }) {
  return { id: await chargeCard(body.customer, body.cents) };
}

export function health() {
  return "ok";
}
`,
  "worker/jobs.py": `import time


class Reconciler:
    def run(self, batch):
        for item in batch:
            self.reconcile(item)

    def reconcile(self, item):
        if not item:
            raise ValueError("empty item")
        return item


def monthly_report():
    return time.time()
`,
  "gateway/handler.go": `package gateway

import "net/http"

type Server struct{}

func (s *Server) ServeCharge(w http.ResponseWriter, r *http.Request) {
	w.WriteHeader(200)
}

func Ping() string {
	return "pong"
}
`,
  "README.md": "# fixture service\n",
};

export function serviceRepo(extra: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "prodtruth-"));
  for (const [p, c] of Object.entries({ ...SERVICE, ...extra })) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "fixture");
  git("config", "user.email", "fixture@example.com");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  git("add", "-A");
  git("commit", "-qm", "service v1");
  git("tag", "v1.0.0");
  return dir;
}

/** Span statistics as a tracing backend would export them: deployed paths, OTel-style names, 14 days. */
export const SPANS_CSV = `file,function,calls,errors,p50ms,p95ms,windowStart,windowEnd,release
/app/src/billing/charge.ts,chargeCard,580000000,1218000,42,180,2026-11-01T00:00:00Z,2026-11-15T00:00:00Z,v1.0.0
/app/src/billing/charge.ts,refund,120000,600,30,90,2026-11-01T00:00:00Z,2026-11-15T00:00:00Z,v1.0.0
/app/src/billing/charge.ts,Invoices.render,2000000,0,8,25,2026-11-01T00:00:00Z,2026-11-15T00:00:00Z,v1.0.0
/app/src/api/routes.ts,handleCharge,580000000,1218000,45,190,2026-11-01T00:00:00Z,2026-11-15T00:00:00Z,v1.0.0
/app/src/api/routes.ts,health,40320,0,1,2,2026-11-01T00:00:00Z,2026-11-15T00:00:00Z,v1.0.0
/srv/worker/jobs.py,jobs.Reconciler.reconcile,90000,2700,5,40,2026-11-01T00:00:00Z,2026-11-15T00:00:00Z,v1.0.0
/srv/worker/jobs.py,jobs.Reconciler.run,900,0,400,900,2026-11-01T00:00:00Z,2026-11-15T00:00:00Z,v1.0.0
/go/src/github.com/acme/svc/gateway/handler.go,github.com/acme/svc/gateway.(*Server).ServeCharge,580000000,0,2,9,2026-11-01T00:00:00Z,2026-11-15T00:00:00Z,v1.0.0
/app/src/billing/charge.ts,,10,0,1,1,2026-11-01T00:00:00Z,2026-11-15T00:00:00Z,v1.0.0
/app/src/billing/charge.ts,chargeCard,ten,0,1,1,2026-11-01T00:00:00Z,2026-11-15T00:00:00Z,v1.0.0
/app/src/billing/charge.ts,chargeCard,5,9,1,1,2026-11-01T00:00:00Z,2026-11-15T00:00:00Z,v1.0.0
/app/vendor/lib.js,helper,10,0,1,1,2026-11-01T00:00:00Z,2026-11-15T00:00:00Z,v1.0.0
`;

/** Sentry API responses for the fake server: the issue list and each issue's latest event. */
export const SENTRY = {
  issues: [
    { id: "101", title: "Error: charge failed", permalink: "https://acme.sentry.io/issues/101/", count: "999999", stats: { "14d": [[1, 2000], [2, 2200]] } },
    { id: "102", title: "ValueError: empty item", permalink: "https://acme.sentry.io/issues/102/", count: "12", stats: { "14d": [[1, 7], [2, 5]] } },
    { id: "103", title: "TypeError: x is undefined", permalink: "https://acme.sentry.io/issues/103/", count: "3", stats: { "14d": [[1, 0], [2, 0]] } },
  ],
  events: {
    "101": {
      release: { version: "v1.0.0" },
      entries: [
        { type: "message", data: { formatted: "customer 4111 1111 1111 1111 declined" } },
        {
          type: "exception",
          data: {
            values: [
              {
                stacktrace: {
                  frames: [
                    { filename: "node:internal/process", absPath: "node:internal/process", function: "processTicks", lineNo: 1, inApp: false },
                    { filename: "/app/src/api/routes.ts", absPath: "/app/src/api/routes.ts", function: "handleCharge", lineNo: 4, inApp: true },
                    { filename: "/app/src/billing/charge.ts", absPath: "/app/src/billing/charge.ts", function: "chargeCard", lineNo: 5, colNo: 23, inApp: true },
                    { filename: "/app/node_modules/provider/index.js", function: "request", lineNo: 9, inApp: false },
                  ],
                },
              },
            ],
          },
        },
      ],
    },
    "102": {
      release: "v1.0.0",
      entries: [{ type: "exception", data: { values: [{ stacktrace: { frames: [{ filename: "jobs.py", absPath: "/srv/worker/jobs.py", module: "jobs", function: "reconcile", lineNo: 11, inApp: true }] } }] } }],
    },
  } as Record<string, unknown>,
};
