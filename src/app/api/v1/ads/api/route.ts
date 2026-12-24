import { keywordRowOrder } from '@/lib/ads/bid-selection';
import { currentAdsEditor } from '@/lib/ads/bid-market';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getUserFromRequest } from '@/lib/auth-unified';
import { hasPermission } from '@/lib/permissions';
import { successResponse, errorResponse } from '@/lib/api-response';

import { z } from 'zod';

// GET /api/v1/ads/api?accountId=xxx — M2 接入状态（ads:view）
export async function GET(request: NextRequest) {
  const user = await getUserFromRequest(request);
  if (!user) return errorResponse('未登录', 'UNAUTHORIZED', 401);
  const ok = await hasPermission(user.id, 'ads:view');
  if (!ok) return errorResponse('权限不足', 'FORBIDDEN', 403);

  const accountId = request.nextUrl.searchParams.get('accountId') || null;
  // Presence check only. Never decrypt credentials or start the Python client here.
  const configured = accountId && await prisma.adAccount.findFirst({
    where: { id:accountId, platformCode:'amazon', isActive:true, deletedAt:null,
      marketplace:{ isActive:true }, clientId:{not:''}, clientSecret:{not:''}, refreshToken:{not:''} },
    select: { externalId:true, marketplace:{select:{code:true}} },
  });
  const ready = !!configured && !!configured.marketplace?.code && /^[0-9]+$/.test(configured.externalId ?? '');
  const response = successResponse({
    configured:ready, mode:'local', dryRun:true, onlineVerified:false,
    marketplace:ready && configured ? configured.marketplace?.code : '',
    message:ready ? '已保存配置，尚未验证在线授权' : '尚未确认广告账户配置',
  });
  response.headers.set('Cache-Control','private, no-store');
  return response;
}

import { inspectSelection, staleSelectionCount, staleSelectionMessage } from '@/lib/ads/bid-selection';
import { usMarketplaceId } from '@/lib/ads/bid-market';

// Local preflight only. No platform requests.
export async function POST(request: NextRequest) {
  const user = await getUserFromRequest(request);
  if (!user) return errorResponse('未登录', 'UNAUTHORIZED', 401);
  const ok = await hasPermission(user.id, 'ads:edit');
  if (!ok) return errorResponse('权限不足', 'FORBIDDEN', 403);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse('请求体不是合法 JSON', 'INVALID_JSON', 400);
  }
  const v = z
    .object({
      accountVersion: z.string().datetime().optional(),
      accountId: z.string().min(1),
      recommendationId: z.string().min(1),
      confirm: z.boolean().default(false),
    })
    .safeParse(body);
  if (!v.success) return errorResponse('参数校验失败', 'VALIDATION_ERROR', 400);
  const { accountId, accountVersion, recommendationId, confirm } = v.data;

  if (confirm) return errorResponse('实盘执行未开放', 'LIVE_DISABLED', 403);
  try {
    const result = await prisma.$transaction(async tx => {
      if (!await currentAdsEditor(tx,user.id)) return null;
      const batch = await tx.adRecommendation.findFirst({
        where: { id: recommendationId, adAccountId: accountId,
          report: { adAccountId: accountId },
          adAccount: { ...(accountVersion && { updatedAt:new Date(accountVersion) }), platformCode: 'amazon', marketplaceId: usMarketplaceId,
            isActive: true, deletedAt: null, marketplace: { code: 'US', currency: 'USD', isActive: true } } },
        select: { id: true, adAccount:{select:{updatedAt:true}} },
      });
      if (!batch) return null;
      const rows = await tx.adKeyword.findMany({
        where: { recommendationId, isSelected: true },
        orderBy: keywordRowOrder(),
        select: { updatedAt:true, adAccountId:true, action:true, overrideAction:true, bid:true, actionBid:true,
          overrideBid:true, keywordText:true, matchType:true, amazonCampaignId:true, adGroupId:true, externalId:true, state:true },
      });
      const summary = inspectSelection(accountId, rows);
      if (!summary || !summary.total) return summary;
      const stale = staleSelectionCount(rows, batch.adAccount.updatedAt);
      if (stale) return { stale };
      await tx.auditLog.create({ data: { userId:user.id, action:'ADS_SELECTION_PREVIEW',
        entityType:'AdRecommendation', entityId:recommendationId, details:{...summary} } });
      return summary;
    }, { isolationLevel:'Serializable' });
    if (!result) return errorResponse('账户或批次不可用', 'INVALID_SCOPE', 403);
    if ('stale' in result) return errorResponse(staleSelectionMessage(result.stale), 'STALE_SELECTION', 409);
    if (!result.total) return errorResponse('请先勾选决策行', 'EMPTY_LIST', 400);
    return successResponse(result, '本地预检完成，未修改平台');
  } catch {
    return errorResponse('预检或审计未完成，请重试', 'PREVIEW_FAILED', 500);
  }
}
