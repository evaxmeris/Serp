import { keywordRowOrder } from '@/lib/ads/bid-selection';
import { currentAdsEditor } from '@/lib/ads/bid-market';
import { inspectSelection, staleSelectionCount, staleSelectionMessage } from '@/lib/ads/bid-selection';
import { usMarketplaceId } from '@/lib/ads/bid-market';
import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getUserFromRequest } from '@/lib/auth-unified';
import { hasPermission } from '@/lib/permissions';
import { errorResponse } from '@/lib/api-response';
import { generateBulkTable } from '@/lib/ads/bulk-table';
import type { AdKeywordRow } from '@/types/ads';
import { z } from 'zod';

// POST /api/v1/ads/bulk-table  — 生成批量操作表 xlsx（返回下载用 Buffer）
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
      accountId: z.string().trim().min(1),
      recommendationId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
      confirmEmpty: z.boolean().default(false),
    })
    .safeParse(body);
  if (!v.success) return errorResponse('参数校验失败', 'VALIDATION_ERROR', 400);
  const { accountId, accountVersion, recommendationId, confirmEmpty } = v.data;

  if (!await currentAdsEditor(prisma,user.id)) return errorResponse('权限已失效','FORBIDDEN',403);
  const loadBatch = (db: Pick<typeof prisma, "adRecommendation">) => db.adRecommendation.findFirst({
    where: { id: recommendationId, adAccountId:accountId, report:{adAccountId:accountId},
      adAccount:{...(accountVersion && {updatedAt:new Date(accountVersion)}),platformCode:'amazon',marketplaceId:usMarketplaceId,isActive:true,deletedAt:null,
        marketplace:{code:'US',currency:'USD',isActive:true}} },
    select: { adAccount:{select:{updatedAt:true}}, keywords:{where:{isSelected:true},orderBy: keywordRowOrder()} },
  });
  const batch = await loadBatch(prisma);
  const rows = batch?.keywords ?? [];
  const summary = batch && inspectSelection(accountId, rows);
  if (!summary) return errorResponse('账户或批次不可用', 'INVALID_SCOPE', 403);
  const stale = staleSelectionCount(rows, batch.adAccount.updatedAt);
  if (stale) return errorResponse(staleSelectionMessage(stale), 'STALE_SELECTION', 409);
  if (summary.duplicate || summary.invalid) {
    return errorResponse(`请复核重复目标 ${summary.duplicate} 行、异常目标 ${summary.invalid} 行`,
      'BULK_SELF_CHECK_FAILED', 400, summary.issues.map(issue=>({
        field:String(issue.line),message:`勾选清单第 ${issue.line} 行：${issue.reason}` })));
  }

  if (rows.length === 0 && !confirmEmpty) {
    return errorResponse('执行清单为空，确认生成空表？', 'EMPTY_LIST', 400);
  }

  // 风险词两行：关闭 + 活动级否定（调用方在勾选时已拆两行 source；这里按 action 归类）
  const inputs = rows.map(row => {
    const raw = (row.overrideAction ?? row.action ?? 'KEEP').toUpperCase();
    // EXPAND（收割精准）/ EXPAND_BROAD（开广泛探测）→ 批量表 CREATE 行（matchType 取行值）
    const action = (raw === 'EXPAND' || raw === 'EXPAND_BROAD' ? 'CREATE' : raw) as 'PAUSE' | 'RAISE_BID' | 'LOWER_BID' | 'NEGATE' | 'CREATE';
    const r = row as unknown as AdKeywordRow;
    // PAUSE/NEGATE 行强制 actionBid=null（批量表禁止 paused+Bid 并存，自检 #4）
    const actionBid = action === 'PAUSE' || action === 'NEGATE' ? null : (row.overrideBid ?? row.actionBid);
    return { row: { ...r, actionBid, amazonCampaignId: row.amazonCampaignId ?? '' }, action };
  });

  try {
    const { buffer, result } = await generateBulkTable(inputs);
    // Re-read the selected rows after XLSX generation, in the audit transaction.
    const failure = await prisma.$transaction(async tx => {
      if (!await currentAdsEditor(tx,user.id)) return 'FORBIDDEN';
      const latest = await loadBatch(tx);
      if (!latest || latest.adAccount.updatedAt.getTime()!==batch?.adAccount.updatedAt.getTime()) return 'FORBIDDEN';
      if (JSON.stringify(latest.keywords)!==JSON.stringify(rows)) return 'STALE_SELECTION';
      await tx.auditLog.create({
        data: {
          userId: user.id, action: 'ADS_BULK_TABLE_GENERATE',
          entityType: 'AdRecommendation', entityId: recommendationId,
          details: { accountId, ...result.stats },
        },
      });
      return null;
    }, { isolationLevel:'Serializable' });
    if (failure==='FORBIDDEN') return errorResponse('账户或权限已失效',failure,403);
    if (failure) return errorResponse('生成期间清单已更改，请重新预检后下载',failure,409);

    return new Response(new Uint8Array(buffer), {
      status: 200,
      headers: {
        'Cache-Control': 'private, no-store',
        'X-Ads-Stats': JSON.stringify(result.stats),
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="ads-bulk-${recommendationId.slice(0, 8)}.xlsx"`,
      },
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('自检失败')) return errorResponse(msg.slice(0, 500), 'BULK_SELF_CHECK_FAILED', 400);
    return errorResponse('批量表生成或审计失败', 'DB_ERROR', 500);
  }
}
