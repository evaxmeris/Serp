const { NextRequest } = require('next/server');
const routes = require('@/app/api/v1/workbench/items/route');
const { prisma } = require('@/lib/prisma');
const { getUserFromRequest } = require('@/lib/auth-unified');
const { hasPermission } = require('@/lib/permissions');

jest.mock('@/lib/auth-unified', () => ({ getUserFromRequest: jest.fn() }));
jest.mock('@/lib/permissions', () => ({ hasPermission: jest.fn() }));
jest.mock('@/lib/prisma', () => ({ prisma: {
  user: { findUnique: jest.fn() }, userRole: { findMany: jest.fn() },
  workbenchItem: { findMany: jest.fn(), groupBy: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
  $transaction: values => Promise.all(values),
} }));
const repo = prisma.workbenchItem;
const role = name => prisma.userRole.findMany.mockResolvedValue([{ role: { name } }]);
const call = (method, body, query = '') => routes[method](new NextRequest(
  'http://localhost/api/v1/workbench/items' + query,
  { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
));
const create = { title: '复核', note: '核对结果', kind: 'AI' };
const update = { title: '复核', note: '完成', status: 'DONE', id: 'item', version: 1 };

beforeEach(() => {
  jest.clearAllMocks();
  getUserFromRequest.mockResolvedValue({ id: 'me', role: 'admin' });
  hasPermission.mockResolvedValue(true);
  prisma.user.findUnique.mockResolvedValue({ isActive: true });
  role('ops');
  repo.findMany.mockResolvedValue([]);
  repo.groupBy.mockResolvedValue([]);
  repo.create.mockResolvedValue({ id: 'item' });
  repo.updateMany.mockResolvedValue({ count: 1 });
});
test.each(['ops','finance'])('%s scope applies to rows, counts and updates', async name => {
  role(name);
  const res = await call('GET', undefined, '?kind=AI&status=ACTIVE&page=2');
  expect(res.status).toBe(200);
  expect(repo.findMany.mock.calls[0][0]).toMatchObject({
    where: { creatorId: 'me', kind: 'AI', status: 'ACTIVE' }, skip: 10,
  });
  expect(repo.groupBy.mock.calls[0][0].where).toEqual({ creatorId: 'me', kind: 'AI' });
  expect((await call('PATCH', update)).status).toBe(200);
  expect(repo.updateMany.mock.calls[0][0].where).toEqual({ creatorId: 'me', id: 'item', version: 1, kind: { in: ['PROJECT', 'AI'] } });
  expect(repo.updateMany.mock.calls[0][0].data.version).toEqual({ increment: 1 });
});
test('owner can read all but cannot create or edit', async () => {
  role('owner');
  repo.groupBy.mockResolvedValue([{ status: 'BLOCKED', _count: { _all: 11 } }]);
  repo.findMany.mockResolvedValue(Array(11).fill({ title: 'demo' }));
  const { data } = await (await call('GET', undefined, '?kind=PROJECT')).json();
  expect(data).toMatchObject({ global: true, canEdit: false, hasMore: true, counts: { BLOCKED: 11, DONE: 0 } });
  expect(data.rows).toHaveLength(10);
  expect((await call('POST', create)).status).toBe(403);
  expect((await call('PATCH', update)).status).toBe(403);
  expect(repo.create).not.toHaveBeenCalled();
  expect(repo.updateMany).not.toHaveBeenCalled();
});
test('identity and scope cannot be supplied by the browser', async () => {
  expect((await call('GET', undefined, '?kind=AI&role=admin')).status).toBe(422);
  expect((await call('POST', { ...create, creatorId: 'other' })).status).toBe(422);
  expect((await call('POST', { ...create, title: '  ' })).status).toBe(422);
  expect((await call('POST', create)).status).toBe(200);
  expect(repo.create.mock.calls[0][0].data.creatorId).toBe('me');
});
test('stale and inaccessible records return the same conflict', async () => {
  repo.updateMany.mockResolvedValueOnce({ count: 0 });
  expect((await call('PATCH', update)).status).toBe(409);
});
test('disabled, unauthorized, unassigned and signed-out users cannot read', async () => {
  prisma.user.findUnique.mockResolvedValueOnce({ isActive: false });
  expect((await call('GET')).status).toBe(403);
  hasPermission.mockResolvedValueOnce(false);
  expect((await call('GET')).status).toBe(403);
  prisma.userRole.findMany.mockResolvedValueOnce([]);
  expect((await call('GET')).status).toBe(403);
  getUserFromRequest.mockResolvedValueOnce(null);
  expect((await call('GET')).status).toBe(401);
  expect(repo.findMany).not.toHaveBeenCalled();
});
test('stale generated client is reported separately from an empty list', async () => {
  try {
    prisma.workbenchItem = undefined;
    const response = await call('GET', undefined, '?kind=AI');
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe('CLIENT_NOT_READY');
  } finally {
    prisma.workbenchItem = repo;
  }
});
test('missing table is distinguishable from an empty list', async () => {
  repo.findMany.mockRejectedValueOnce(Object.assign(new Error('fixture'), { code: 'P2021' }));
  const res = await call('GET', undefined, '?kind=PROJECT');
  expect(res.status).toBe(503);
  expect((await res.json()).code).toBe('MIGRATION_REQUIRED');
});
test('generic admin edits cannot close a scoped advertising review', async () => {
  role('admin');
  repo.updateMany.mockResolvedValueOnce({ count: 0 });
  expect((await call('PATCH', update)).status).toBe(409);
  expect(repo.updateMany.mock.calls[0][0].where.kind.in).not.toContain('ADS_DAY');
  expect((await call('POST', { title:'sample', note:'', kind:'ADS_DAY' })).status).toBe(422);
});
