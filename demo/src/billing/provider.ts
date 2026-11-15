export const provider = {
  charge: async (customer: string, cents: number) => ({ ok: cents > 0, id: customer + cents }),
  refund: async (id: string) => ({ ok: true, id }),
};

export function retryPolicy(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, 30000);
}
