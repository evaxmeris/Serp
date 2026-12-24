/**
 * 同步配置管理 API
 * 
 * GET /api/sync/config?platformCode=alibaba  - 获取配置
 * PUT /api/sync/config                       - 更新配置
 */

import { NextRequest } from 'next/server';
import { getUserFromRequest } from '@/lib/auth-unified';
import { errorResponse, successResponse } from '@/lib/api-response';
import { prisma } from '@/lib/prisma';
import { platformRegistry } from '@/lib/sync';
import {mayConfigure,sealedCredentials} from '@/lib/sync/config-security'

// 读取和保存均只返回可展示字段。
const publicFields={id:true,platformCode:true,marketplaceId:true,platformName:true,enabled:true,syncIntervalMin:true,updatedAt:true}

export async function GET(request: NextRequest) {
  try {
    // 认证检查
    const session = await getUserFromRequest(request);
    if (!session) {
      return errorResponse('未认证，请先登录', 'UNAUTHORIZED', 401);
    }
    
    if(!await mayConfigure(session.id))return errorResponse('权限不足','FORBIDDEN',403)
    // 获取查询参数
    const { searchParams } = new URL(request.url);
    const platformCode = searchParams.get('platformCode');
    const marketplaceId = searchParams.get('marketplaceId');
    
    if (!platformCode) {
      // 返回所有平台配置
      const configs = await prisma.platformSyncConfig.findMany({select:publicFields})
      return successResponse({configs})
    }

    // 返回指定平台配置（多站点：可精确到 marketplaceId，否则取该平台任一配置）
    const config = marketplaceId !== null
      ? await prisma.platformSyncConfig.findUnique({
          select:publicFields,where: { platformCode_marketplaceId: { platformCode, marketplaceId } },
        })
      : await prisma.platformSyncConfig.findFirst({
          select:publicFields,where: { platformCode },
          orderBy: { updatedAt: 'desc' },
        });
    
    if (!config) {
      return errorResponse('配置不存在', 'CONFIG_NOT_FOUND', 404);
    }
    
    return successResponse({config})
  }catch{
    return errorResponse('查询配置失败','CONFIG_QUERY_FAILED',500)
  }
}

export async function PUT(request: NextRequest) {
  try {
    // 认证检查（需要管理员权限）
    const session = await getUserFromRequest(request);
    if (!session) {
      return errorResponse('未认证，请先登录', 'UNAUTHORIZED', 401);
    }
    
    if(!await mayConfigure(session.id))return errorResponse('权限不足','FORBIDDEN',403)
    // 解析请求体
    const body = await request.json();
    const { platformCode, marketplaceId, enabled, syncIntervalMin, credentials, settings } = body;
    
    if (!platformCode) {
      return errorResponse('缺少 platformCode 参数', 'INVALID_REQUEST', 400);
    }
    
    // 检查平台是否已注册
    const adapter = platformRegistry.get(platformCode);
    if (!adapter) {
      return errorResponse(`平台 ${platformCode} 未注册`, 'PLATFORM_NOT_FOUND', 404);
    }
    
    const siteId=marketplaceId??''
    if(typeof siteId!=='string'||typeof platformCode!=='string'||(credentials!==undefined&&
      (!credentials||typeof credentials!=='object'||Array.isArray(credentials))))return errorResponse('配置格式错误','INVALID_REQUEST',400)
    const key={platformCode,marketplaceId:siteId}
    const previous=await prisma.platformSyncConfig.findUnique({where:{platformCode_marketplaceId:key}})
    const patch=credentials??{}
    const changed=Object.values(patch).some(v=>typeof v!=='string'||v.trim())
    const data={enabled,syncIntervalMin,settings,
      credentials:changed?sealedCredentials(previous?.credentials??{},patch):undefined}
    const config=previous?await prisma.platformSyncConfig.update({
      where:{id:previous.id,updatedAt:previous.updatedAt},data,select:publicFields
    }):await prisma.platformSyncConfig.create({data:{...key,...data,credentials:data.credentials??{},
      platformName:siteId?`${adapter.platformName} (${siteId})`:adapter.platformName,
      enabled:enabled??false,syncIntervalMin:syncIntervalMin??120},select:publicFields})
    return successResponse({config,message:'配置已保存'})
  }catch{
    return errorResponse('保存失败，请核对服务器加密配置并刷新重试','CONFIG_SAVE_FAILED',500)
  }
}
