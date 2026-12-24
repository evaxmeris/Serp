import { prisma } from '@/lib/prisma';

const day = 86400000;
const offset = 8 * 3600000;

// Two closed Monday-to-Monday periods, independent of the server timezone.
export function closedWeeks(now: Date) {
  const local = new Date(now.getTime() + offset);
  const end = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate())
    - ((local.getUTCDay() + 6) % 7) * day - offset;
  return [new Date(end - 14 * day), new Date(end - 7 * day), new Date(end)] as const;
}

async function counts(gte: Date, lt: Date) {
  const range = { gte, lt };
  const [sales, retail] = await Promise.allSettled([
    prisma.order.count({ where: { createdAt: range, deletedAt: null } }),
    prisma.platformOrder.count({ where: { OR: [
      { orderDate: range }, { orderDate: null, orderedAt: range },
    ] } }),
  ]);
  return {
    sales: sales.status === 'fulfilled' ? sales.value : null,
    retail: retail.status === 'fulfilled' ? retail.value : null,
  };
}

export async function weeklyOrders(now: Date) {
  const [start, middle, end] = closedWeeks(now);
  const [previous, last] = await Promise.all([counts(start, middle), counts(middle, end)]);
  const label = (date: Date, shift = 0) =>
    new Date(date.getTime() + offset + shift * day).toISOString().slice(0, 10);
  return { from: label(middle), through: label(end, -1), previous, last };
}
