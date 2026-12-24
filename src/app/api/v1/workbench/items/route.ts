import { NextRequest } from 'next/server';
import { z } from 'zod';
import { getUserFromRequest } from '@/lib/auth-unified';
import { errorResponse, successResponse } from '@/lib/api-response';
import { hasPermission } from '@/lib/permissions';
import { prisma } from '@/lib/prisma';
import { resolveWorkbenchRoles } from '@/lib/workbench';
import { kinds, states } from '@/lib/workbench-items';

const query = z.object({
  kind: z.enum(kinds), status: z.enum(states).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
}).strict();
const fields = { title: z.string().trim().min(1).max(100), note: z.string().trim().max(500) };
const create = z.object({ ...fields, kind: z.enum(kinds) }).strict();
const change = z.object({ ...fields, id: z.string().min(1).max(64),
  version: z.number().int().positive().max(2147483646), status: z.enum(states) }).strict();
const invalid = () => errorResponse('请检查事项内容、状态或页码', 'INVALID_INPUT', 422);
const denied = () => errorResponse('没有此操作权限', 'FORBIDDEN', 403);

async function handle(req: NextRequest) {
  try {
    const user = await getUserFromRequest(req);
    if (!user?.id) return errorResponse('请先登录', 'UNAUTHORIZED', 401);
    const account = await prisma.user.findUnique({ where: { id: user.id }, select: { isActive: true } });
    if (!account?.isActive) return denied();
    // Resolve current DB roles only. Never accept a preview role or a client-supplied scope.
    const { effective } = await resolveWorkbenchRoles(user.id);
    if (!['admin','owner','ops','finance'].includes(effective)
        || !await hasPermission(user.id, 'workbench:view')) return denied();
    const global = effective === 'admin' || effective === 'owner';
    const scope = global ? {} : { creatorId: user.id };
    const canEdit = effective !== 'owner';
    // A running dev server may still hold a pre-migration Prisma client.
    if (!prisma.workbenchItem)
      return errorResponse('跟踪模块尚未加载，请由管理员核对客户端版本', 'CLIENT_NOT_READY', 503);
    if (req.method === 'GET') {
      const parsed = query.safeParse(Object.fromEntries(req.nextUrl.searchParams));
      if (!parsed.success) return invalid();
      const { kind, status, page } = parsed.data;
      const where = { ...scope, kind };
      const summary = prisma.workbenchItem.groupBy({ by: ['status'], where, _count: { _all: true } });
      const [rows, groups] = await prisma.$transaction([
        prisma.workbenchItem.findMany({
          where: { ...where, status }, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
          select: { id: true, title: true, note: true, status: true, version: true, updatedAt: true },
          take: 11, skip: (page - 1) * 10,
        }),
        summary,
      ], { isolationLevel: 'RepeatableRead' });
      const counts = Object.fromEntries(states.map(state =>
        [state, groups.find(g => g.status === state)?._count._all ?? 0]));
      const result = successResponse({ rows: rows.slice(0, 10), counts, global, canEdit, hasMore: rows.length > 10 });
      result.headers.set('Cache-Control', 'private, no-store');
      return result;
    }
    if (!canEdit) return denied();
    if (req.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return invalid();
    const body = await req.json().catch(() => null);
    if (req.method === 'POST') {
      const parsed = create.safeParse(body);
      if (!parsed.success) return invalid();
      return successResponse(await prisma.workbenchItem.create({
        data: { ...parsed.data, creatorId: user.id }, select: { id: true },
      }));
    }
    const parsed = change.safeParse(body);
    if (!parsed.success) return invalid();
    const { id, version, ...changes } = parsed.data;
    const updated = await prisma.workbenchItem.updateMany({
      where: { ...scope, id, version, kind: { in: [...kinds] } }, data: { ...changes, version: { increment: 1 } },
    });
    if (!updated.count) return errorResponse('记录已更改或不可访问，请刷新后重试', 'CONFLICT', 409);
    return successResponse({ id, version: version + 1 });
  } catch (e) {
    if (e instanceof Error && 'code' in e && e.code === 'P2021')
      return errorResponse('跟踪表尚未安装，请联系管理员', 'MIGRATION_REQUIRED', 503);
    return errorResponse('暂时无法访问跟踪记录');
  }
}

export { handle as GET, handle as POST, handle as PATCH };
