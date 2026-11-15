import { chargeCard } from "../billing/charge";

export async function handleCharge(body: { customer: string; cents: number }) {
  return { id: await chargeCard(body.customer, body.cents) };
}

export function health(): string {
  return "ok";
}
