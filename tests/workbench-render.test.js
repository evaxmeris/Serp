// Run the real GET handler and render its response without credentials or a DB.
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { NextRequest } = require('next/server');
const { GET } = require('@/app/api/v1/workbench/route');
const Home = require('@/components/workbench/WorkbenchHome').default;
const { buildReconcileReport } = require('@/lib/overseas-reconcile');
const { getUserFromRequest } = require('@/lib/auth-unified');
const { prisma } = require('@/lib/prisma');
const { closedWeeks, weeklyOrders } = require('@/lib/workbench-weekly');

jest.mock('@/lib/auth-unified', () => ({ getUserFromRequest: jest.fn() }));
jest.mock('@/components/ui/toast', () => ({
  useToast: () => ({ toast: {}, toasts: [] }), ToastContainer: () => null,
}));
jest.mock('@/lib/overseas-reconcile', () => ({
  getReconcileThreshold: () => 3, buildReconcileReport: jest.fn(),
}));
jest.mock('@/lib/prisma', () => ({ prisma: {
  userRole: { findMany: jest.fn() },
  order: { count: () => 7, aggregate: () => ({ _count: 2, _sum: { balanceAmount: 10 } }) },
  platformOrder: { count: () => 13 }, $queryRaw: () => [{ value: 100 }],
  overseasInventory: { aggregate: () => ({ _sum: { quantity: 12, reservedQty: 2 } }) },
  overseasWarehouse: { findMany: () => [{ id: 'a', code: 'A' }, { id: 'b', code: 'B' }] },
  platformInventorySnapshot: { findMany: () => [{ platformCode: 'fixture' }] },
  platformSyncLog: { count: () => 0 }, replenishmentSuggestion: { count: () => 0 },
} }));

beforeEach(() => {
  getUserFromRequest.mockResolvedValue({ id: 'fixture', role: 'owner' });
  prisma.userRole.findMany.mockResolvedValue([{ role: { name: 'owner' } }]);
  buildReconcileReport.mockResolvedValue({ summary: { alertCount: 0 } });
});
afterEach(() => jest.restoreAllMocks());

async function page(query = "?role=owner") {
  const response = await GET(new NextRequest('http://localhost/api/v1/workbench' + query));
  expect(response.status).toBe(200);
  const { data } = await response.json();
  // Seed the loaded state, leaving the remainder of React's hooks intact.
  jest.spyOn(React, 'useState').mockReturnValueOnce(['ready', jest.fn()])
    .mockReturnValueOnce([data, jest.fn()]);
  return renderToStaticMarkup(React.createElement(Home));
}
test('owner receives distinct B2B and retail measures', async () => {
  const html = await page();
  expect(html).toContain('7 单');
  expect(html).toContain('13 单');
  expect(html).toContain('复制简报');
  expect(html).toContain('待决策与跟进');
  expect(html).toContain('请财务核对');
  expect(html).toContain('运营周报 · 订单量');
});
test('one failed warehouse must prevent an all-clear even when confirmed alerts are zero', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  buildReconcileReport.mockRejectedValueOnce(new Error('fixture'));
  const html = await page();
  expect(html).toContain('1 个仓库与平台组合对账失败');
  expect(html.indexOf('先补齐缺失')).toBeGreaterThan(0);
  expect(html.indexOf('先补齐缺失')).toBeLessThan(html.indexOf('请财务核对'));
  expect(html).not.toContain('暂无告警');
});
test('ops role cannot request owner brief via query or stale session', async () => {
  prisma.userRole.findMany.mockResolvedValue([{ role: { name: 'ops' } }]);
  const html = await page();
  expect(html).not.toContain('复制简报');
  expect(html).not.toContain('待决策与跟进');
  expect(html).not.toContain('运营周报');
  expect(html).toContain('运营');
});

test('weekly periods roll over at Monday midnight in Shanghai, including New Year', () => {
  const now = new Date('2027-01-03T16:00:00Z');
  expect(closedWeeks(now).map(d => d.toISOString())).toEqual([
    '2026-12-20T16:00:00.000Z', '2026-12-27T16:00:00.000Z', '2027-01-03T16:00:00.000Z',
  ]);
  expect(closedWeeks(new Date(+now - 1))[2]).toEqual(closedWeeks(now)[1]);
});

test('retail fallback cannot double count and a failed period is not zero', async () => {
  const count = jest.spyOn(prisma.platformOrder, 'count')
    .mockRejectedValueOnce(new Error('fixture')).mockResolvedValueOnce(0);
  const now = new Date('2026-12-15T01:00:00Z');
  const report = await weeklyOrders(now);
  const [, gte, lt] = closedWeeks(now);
  expect(count.mock.calls[1][0].where.OR).toEqual([
    { orderDate: { gte, lt } }, { orderDate: null, orderedAt: { gte, lt } },
  ]);
  expect(report).toEqual({ from: '2026-12-07', through: '2026-12-13',
    last: { sales: 7, retail: 0 }, previous: { sales: 7, retail: null } });
});
test('signed out requests never read the workbench', async () => {
  getUserFromRequest.mockResolvedValue(null);
  prisma.userRole.findMany.mockClear();
  expect((await GET(new NextRequest('http://localhost/api/v1/workbench'))).status).toBe(401);
  expect(prisma.userRole.findMany).not.toHaveBeenCalled();
});

test.each([
  [['dashboard:view'], true, false, false],
  [['ads:view'], false, true, false],
  [['ads:admin'], false, false, false],
  [['ads:view','ads:admin'], false, true, false],
])('workbench personal shortcuts use active grants %j',async(codes,knowledge,ads,sites)=>{
  prisma.userRole.findMany.mockResolvedValue([{role:{name:'owner',permissions:codes.map(code=>({permission:{code}}))}}])
  const html=await page('')
  expect(html.includes('href="/knowledge"')).toBe(knowledge)
  expect(html.includes('href="/ads/dashboard"')).toBe(ads)
  expect(html.includes('href="/ads/inventory#stock-cover"')).toBe(ads)
  expect(html.includes('href="/ads/inventory"')).toBe(false)
  expect(html.includes('href="/ads/sites#us-binding"')).toBe(sites)
})
test('role preview never shows personal binding controls',async()=>{
  prisma.userRole.findMany.mockResolvedValue([{role:{name:'super-admin'}}])
  expect(await page()).not.toContain('href="/ads/sites#us-binding"')
})

test('local super-admin can find US binding from the personal workbench', async()=>{
  const mode=process.env.NODE_ENV
  try{
    process.env.NODE_ENV='development'
    prisma.userRole.findMany.mockResolvedValue([{role:{name:'super-admin'}}])
    expect(await page('')).toContain('href="/ads/sites#us-binding"')
  }finally{process.env.NODE_ENV=mode}
})
