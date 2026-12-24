import { currentAdsViewer } from '@/lib/ads/bid-market';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getUserFromRequest } from '@/lib/auth-unified';
import { hasPermission } from '@/lib/permissions';
import { listResponse, errorResponse } from '@/lib/api-response';
import { z } from 'zod';

// GET /api/v1/ads/recommendations?accountId=&page=&limit=
export async function GET(request: NextRequest) {
  const user = await getUserFromRequest(request);
  if (!user) return errorResponse('未登录', 'UNAUTHORIZED', 401);
  const ok = await hasPermission(user.id, 'ads:view');
  if (!ok || !await currentAdsViewer(prisma, user.id)) return errorResponse('权限不足', 'FORBIDDEN', 403);

  const sp = request.nextUrl.searchParams;
  const page = z.coerce.number().int().positive().default(1).catch(1).parse(sp.get('page'));
  const limit = z.coerce.number().int().positive().max(100).default(20).catch(20).parse(sp.get('limit'));
  const accountId = sp.get('accountId') || undefined;

  const version = sp.get('accountVersion');
  if (sp.getAll('accountId').length > 1 || sp.getAll('accountVersion').length > 1 ||
      (version !== null && (!accountId || !z.string().datetime().safeParse(version).success)))
    return errorResponse('请核对广告账户及版本', 'VALIDATION_ERROR', 400);
  const scope = { id: accountId, platformCode: 'amazon', isActive: true, deletedAt: null,
    marketplace: { isActive: true }, ...(version && { updatedAt: new Date(version) }) };
  const accounts = await prisma.adAccount.findMany({
    where: scope,
    select: { id: true },
  });
  const where = {
    OR: accounts.map(({id}) => ({ adAccountId: id, report: { adAccountId: id } })),
    adAccount: scope,
  };
  const [total, items] = await Promise.all([
    prisma.adRecommendation.count({ where }),
    prisma.adRecommendation.findMany({
      where,
      include: {
        report: { select: { id: true, reportType: true, startDate: true, endDate: true, fileName: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);

  if (!await currentAdsViewer(prisma, user.id)) return errorResponse('权限不足', 'FORBIDDEN', 403);
  if (version && (!accounts.length || !await prisma.adAccount.findFirst({ where: scope, select: { id: true } })))
    return errorResponse('账户已更新，请刷新账户后重新核对', 'ACCOUNT_CHANGED', 409);
  return listResponse(
    items.map(r => {
      const result = (r.result ?? {}) as { degraded?: boolean; summary?: unknown; account?: Record<string,unknown> };
      return {
        id: r.id,
        version: r.version,
        createdAt: r.createdAt,
        report: r.report,
        summary: result.summary ?? null,
        // 看板只返回四个账户指标，缺失值保留为空。
        metrics: Object.fromEntries(['spend','sales','orders','acos'].map(key => {
          const value = result.account?.[key];
          return [key, typeof value === 'number' && Number.isFinite(value) ? value : null];
        })),
        degraded: result.degraded === true || (r.params as {degraded?:boolean}|null)?.degraded === true,
      };
    }),
    { page, limit, total, totalPages: Math.ceil(total / limit) },
  );
}
