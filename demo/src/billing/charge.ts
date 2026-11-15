import { provider } from "./provider";

export async function chargeCard(customer: string, cents: number): Promise<string> {
  const res = await provider.charge(customer, Math.round(cents));
  if (!res.ok) throw new Error("charge failed");
  return res.id;
}

export function refund(id: string) {
  return provider.refund(id);
}

export const formatAmount = (cents: number): string => `$${(cents / 100).toFixed(2)}`;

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
