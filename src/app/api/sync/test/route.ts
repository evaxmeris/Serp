/**
 * 平台连接测试 API
 * POST /api/sync/test
 * 测试平台 API 凭据是否有效
 */

import { NextRequest } from 'next/server';
import { getUserFromRequest } from '@/lib/auth-unified';
import { errorResponse, successResponse } from '@/lib/api-response';
import { prisma } from '@/lib/prisma';
import { platformRegistry } from '@/lib/sync';
import { decryptCredentials } from '@/lib/crypto-utils';

import {mayConfigure,sealedCredentials} from '@/lib/sync/config-security'

export async function POST(request: NextRequest) {
  try {
    const session = await getUserFromRequest(request);
    if (!session) return errorResponse('未认证，请先登录', 'UNAUTHORIZED', 401);

    if(!await mayConfigure(session.id))return errorResponse('权限不足','FORBIDDEN',403)
    const body = await request.json();
    const { platformCode, marketplaceId } = body;

    if (!platformCode) return errorResponse('缺少 platformCode', 'VALIDATION_ERROR', 400);

    // 检查平台适配器是否存在
    const adapter = platformRegistry.get(platformCode);
    if (!adapter) return errorResponse(`平台 ${platformCode} 未注册`, 'PLATFORM_NOT_FOUND', 404);

    // 读取配置（多站点：可按 marketplaceId 精确匹配）
    const config = await prisma.platformSyncConfig.findFirst({
      where: {
        platformCode,
        ...(marketplaceId !== undefined && marketplaceId !== null ? { marketplaceId } : {}),
      },
      orderBy: { updatedAt: 'desc' },
    });

    if (!config) {
      return errorResponse('未找到平台配置，请先在平台管理中保存凭据', 'CONFIG_NOT_FOUND', 404);
    }

    if (!config.enabled) {
      return successResponse({
        connected: false,
        message: '平台未启用，请先启用后再测试',
        details: null,
      });
    }

    // 解密凭据
    const credentials = decryptCredentials(config.credentials) || {};

    // 构建完整的平台配置
    const platformConfig = {
      id: config.id,
      platformCode,
      marketplaceId: config.marketplaceId || '',
      platformName: adapter.platformName,
      enabled: config.enabled,
      syncIntervalMin: config.syncIntervalMin || 120,
      credentials,
      settings: (config.settings || {}) as Record<string, any>,
    };

    // 调用认证测试
    const authResult = await adapter.authenticate(platformConfig);

    // 如果 token 被刷新了，自动保存新 token
    const refreshedToken = (authResult as any).refreshedToken;
    const newRefreshToken = (authResult as any).newRefreshToken;
    if (refreshedToken) {
      await prisma.platformSyncConfig.update({
        where: { id: config.id, updatedAt:config.updatedAt },
        data: {
          credentials: sealedCredentials(config.credentials,{
            accessToken: refreshedToken,
            ...(newRefreshToken ? { refreshToken: newRefreshToken } : {}),
          }),
        },
      });
    }

    if (authResult.success) {
      const msg = refreshedToken ? 'Token 已自动续期，连接成功！' : '连接成功！API 凭据配置正确';
      return successResponse({
        connected: true,
        message: msg,
        details: null,
      });
    } else {
      return successResponse({
        connected: false,
        message: '连接失败',
        details: null,
      });
    }

  } catch (error) {

    return errorResponse(
      '测试连接失败',
      'TEST_FAILED',
      500
    );
  }
}
