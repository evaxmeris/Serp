/**
 * 多平台订单同步服务
 *
 * 负责：
 * 1. 从各平台拉取新订单
 * 2. 按订单性质分流落库：
 *    - B2B 单（阿里国际站等）：写入 B2B 的 Order 表，必要时关联/创建客户
 *    - 零售单（Amazon / TikTok / Shopify）：写入 PlatformOrder 镜像表，
 *      不创建 Customer、不创建 Order，避免污染 B2B 账套
 * 3. 记录同步日志
 * 4. 通知业务员
 * 5. 互斥锁：防止同一平台（同一站点）并发同步
 * 6. 重试机制：指数退避，最多 3 次
 */

import {syncDiagnostic} from './sync-diagnostic'
import type {Prisma} from '@prisma/client'
import { initialShopId, retailScope } from './retail-scope';
import { prisma } from '@/lib/prisma';
import { decryptCredentials } from '@/lib/crypto-utils';
import { platformRegistry } from './registry';
import {
  mapUnifiedOrderToERP,
  updateOrderStatus,
  mapUnifiedOrderToPlatformOrder,
  mapUnifiedOrderToPlatformOrderUpdate,
  resolvePlatformType,
} from './mapper';
import type { UnifiedOrder, SyncResult, PlatformConfig } from './types';

// ============================================
// 零售平台判定
// ============================================

/**
 * 兜底名单：适配器未声明 orderKind 时，这些平台按零售单处理。
 * 适配器上的 orderKind 字段优先。
 */
const RETAIL_PLATFORM_CODES = new Set(['amazon', 'tiktok', 'shopify']);

/**
 * 判断某平台同步过来的订单是否为零售单（写 PlatformOrder 镜像表）
 */
export function isRetailPlatform(platformCode: string, adapter?: { orderKind?: string }): boolean {
  const kind = adapter?.orderKind ?? platformRegistry.get(platformCode)?.orderKind;
  if (kind) return kind === 'RETAIL';
  return RETAIL_PLATFORM_CODES.has((platformCode || '').toLowerCase());
}

// ============================================
// 互斥锁：内存 Map，跟踪正在同步的平台（platformCode@marketplaceId）
// ============================================
const syncingPlatforms = new Set<string>();

// ============================================
// 重试工具函数
// ============================================

/** 判断错误是否可重试（网络/临时故障 vs 认证/配置错误） */
function isRetryableError(error: Error): boolean {
  const message = error.message.toLowerCase();
  
  // 不可重试：认证失败、配置错误、权限问题
  const nonRetryable = [
    'auth', 'authenticate', 'credential', '401', 'unauthorized',
    'config', 'not configured', 'not enabled', 'bad request',
    '400', '404', 'permission', 'forbidden', '403',
    'invalid api key', 'invalid token', 'token expired',
  ];
  if (nonRetryable.some(k => message.includes(k))) {
    return false;
  }
  
  // 明确可重试：网络超时、503、429、连接错误
  const retryable = [
    'timeout', 'timed out', 'econn', 'etimedout', 'econnrefused',
    'econnreset', 'enotfound', '503', '502', '504',
    '429', 'rate limit', 'network', 'dns', 'temporary',
    'fetch failed', 'socket', 'unreachable',
  ];
  if (retryable.some(k => message.includes(k))) {
    return true;
  }
  
  // 默认策略：未知错误归为不可重试（安全第一）
  return false;
}

/** 延迟工具函数 */
function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** 带指数退避重试的 fetchOrders 包装器 */
async function fetchWithRetry(
  adapter: { fetchOrders: Function },
  params: { page?: number; pageSize: number; createdAtStart?: Date },
  config: PlatformConfig,
  platformCode: string,
  check?:()=>Promise<void>,
): Promise<{ orders: UnifiedOrder[]; retryCount: number }> {
  let lastError: Error | null = null;
  const maxRetries = 3;
  
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await check?.()
    try {
      const orders = await adapter.fetchOrders(params, config);
      return { orders, retryCount: attempt }; // attempt=0 表示首次成功，无需重试
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      
      // 判断是否可重试
      if (!isRetryableError(lastError)) {
        console.error(`[Sync ${platformCode}] 不可重试错误（跳过重试）: ${syncDiagnostic(platformCode,lastError)}`);
        throw lastError;
      }
      
      // 已达最大重试次数
      if (attempt >= maxRetries) {
        console.error(`[Sync ${platformCode}] 已达最大重试次数 (${maxRetries})，放弃`);
        throw lastError;
      }
      
      // 指数退避：1s, 2s, 4s
      const delayMs = Math.pow(2, attempt) * 1000;
      console.warn(
        `[Sync ${platformCode}] 第 ${attempt + 1}/${maxRetries} 次重试 ` +
        `（等待 ${delayMs / 1000}s，错误: ${syncDiagnostic(platformCode,lastError)}）`
      );
      await sleep(delayMs);
    }
  }
  
  throw lastError!;
}

/**
 * 执行指定平台的订单同步
 * 
 * @param platformCode 平台代码
 * @param triggerType 触发类型（manual/scheduled）
 * @param marketplaceId 站点标识（可选，多站点场景；不传则用配置里的默认站点）
 * @returns 同步结果
 */
export async function executePlatformSync(
  platformCode: string,
  triggerType: 'manual' | 'scheduled' | 'webhook' = 'scheduled',
  marketplaceId?: string
): Promise<SyncResult> {
  const startTime = Date.now();
  const errors: string[] = [];
  const lockKey = marketplaceId ? `${platformCode}@${marketplaceId}` : platformCode;
  
  // ============================================
  // 互斥锁检查：防止同一平台并发同步
  // ============================================
  if (syncingPlatforms.has(lockKey)) {
    console.warn(`[Sync ${lockKey}] 平台正在同步中，跳过本次同步（互斥锁保护）`);
    return {
      platformCode,
      status: 'failed',
      ordersFound: 0,
      ordersSynced: 0,
      ordersFailed: 0,
      errors: [`平台 ${lockKey} 正在同步中，跳过本次同步`],
      durationMs: Date.now() - startTime,
    };
  }
  
  // 获取互斥锁
  syncingPlatforms.add(lockKey);
  
  // 累计重试次数（跨所有分页）
  let totalRetryCount = 0;
  
  // 1. 获取平台适配器
  const adapter = platformRegistry.get(platformCode);
  if (!adapter) {
    syncingPlatforms.delete(lockKey); // 释放锁
    return {
      platformCode,
      status: 'failed',
      ordersFound: 0,
      ordersSynced: 0,
      ordersFailed: 0,
      errors: [`平台 ${platformCode} 未注册`],
      durationMs: Date.now() - startTime,
    };
  }
  
  // 2. 创建同步日志
  const syncLog = await prisma.platformSyncLog.create({
    data: {
      platformCode,
      marketplaceId: marketplaceId || '',
      resource: 'orders',
      triggerType,
      status: 'processing',
      retryCount: 0,
    },
  });
  
  try {
    // 3. 获取平台配置（显式站点禁止回退到其他站点）
    const platformConfig =
      (await prisma.platformSyncConfig.findUnique({
        where: {
          platformCode_marketplaceId: {
            platformCode,
            marketplaceId: marketplaceId || '',
          },
        },
      })) ||
      (!marketplaceId && await prisma.platformSyncConfig.findFirst({
        where: { platformCode },
        orderBy: { updatedAt: 'desc' },
      }));
    
    if (!platformConfig || !platformConfig.enabled) {
      await prisma.platformSyncLog.update({
        where: { id: syncLog.id },
        data: {
          status: 'failed',
          errorMessage: `平台 ${platformCode} 未启用或未配置`,
          completedAt: new Date(),
          durationMs: Date.now() - startTime,
        },
      });
      
      return {
        platformCode,
        status: 'failed',
        ordersFound: 0,
        ordersSynced: 0,
        ordersFailed: 0,
        errors: ['平台未启用或未配置'],
        durationMs: Date.now() - startTime,
      };
    }
    
    const decryptedCredentials = decryptCredentials(platformConfig.credentials) as Record<string, string>;
    const rawSettings = (platformConfig.settings as Record<string, any>) || {};
    // 站点解析优先级：显式入参 > 配置行 > 凭据/站点设置
    const effectiveMarketplaceId =
      marketplaceId ||
      platformConfig.marketplaceId ||
      decryptedCredentials?.marketplaceId ||
      rawSettings?.marketplaceId ||
      '';
    
    if (platformCode === 'amazon' && [decryptedCredentials?.marketplaceId,rawSettings.marketplaceId]
      .some(site=>site && site!==effectiveMarketplaceId)) throw Error('站点配置不一致，已停止订单同步');
    // 构建配置对象
    const config: PlatformConfig = {
      id: platformConfig.id,
      platformCode: platformConfig.platformCode,
      marketplaceId: effectiveMarketplaceId,
      enabled: platformConfig.enabled,
      syncIntervalMin: platformConfig.syncIntervalMin,
      credentials: effectiveMarketplaceId
        ? { ...decryptedCredentials, marketplaceId: effectiveMarketplaceId }
        : decryptedCredentials,
      settings: Object.keys(rawSettings).length > 0 ? rawSettings : undefined,
    };
    
    let binding:OrderBinding|undefined
    let shopCheck:(()=>Promise<void>)|undefined
    if(platformCode==='amazon' && effectiveMarketplaceId==='ATVPDKIKX0DER' && triggerType==='scheduled'){
      const seller=decryptedCredentials?.sellerId
      if(!seller || seller===effectiveMarketplaceId || !/^[A-Z0-9]{2,32}$/.test(seller))
        throw Error('美站订单调度需先核实卖家归属')
      const initial=await verifiedAmazonShop(effectiveMarketplaceId,seller)
      binding={shopId:initial.id,shopVersion:initial.updatedAt,configId:platformConfig.id,configVersion:platformConfig.updatedAt}
      shopCheck=async()=>{
        const current=await verifiedAmazonShop(effectiveMarketplaceId,seller)
        if(current.id!==initial.id||+current.updatedAt!==+initial.updatedAt)throw Error('订单同步期间店铺版本变化')
      }
    }
    // 4. 获取上次同步时间
    const lastSyncAt = platformConfig.lastSyncAt;

    // 5. 拉取订单（基于时间的增量同步）
    const amazon=platformCode==='amazon'
    const checkpoint=amazon
      ? {id:platformConfig.id,updatedAt:platformConfig.updatedAt,enabled:true,isSyncing:false}
      : {id:platformConfig.id}
    const checkSource=amazon?async()=>{
      const state=await prisma.platformSyncConfig.findUnique({where:{id:platformConfig.id},
        select:{isSyncing:true,updatedAt:true,enabled:true}})
      if(state?.isSyncing)throw Error('库存同步占用')
      if(!state?.enabled||+state.updatedAt!==+platformConfig.updatedAt)throw Error('拉取期间订单同步配置变化')
      await shopCheck?.()
    }:undefined
    const cutoff=new Date(Date.now()-(amazon?180000:0))
    const fetchParams = {
      hasMore: undefined as boolean|undefined,
      page: 1,
      pageSize: 50,
      createdAtStart: amazon && lastSyncAt ? new Date(Math.min(+lastSyncAt,+cutoff)-60000) : lastSyncAt || undefined,
      createdAtEnd: cutoff,
    };

    let allOrders: UnifiedOrder[] = [];
    let hasMore = true;
    // 放宽页数限制以避免意外死循环（500 页 = 25000 条，远大于实际场景）
    const MAX_PAGES = 500;

    while (hasMore) {
      // 使用重试机制拉取订单（指数退避，最多 3 次）
      const { orders, retryCount } = await fetchWithRetry(
        adapter,
        fetchParams,
        config,
        platformCode,
        checkSource,
      );
      totalRetryCount += retryCount;

      if (orders.length > 0) {
        allOrders = allOrders.concat(orders);
      }

      // 检查是否有更多页
      if (!(fetchParams.hasMore ?? (orders.length >= fetchParams.pageSize))) {
        hasMore = false;
      } else {
        fetchParams.page = (fetchParams.page || 1) + 1;
      }

      // 安全限制：防止死循环，最多拉取 MAX_PAGES 页
      if (fetchParams.page > MAX_PAGES) {
        if(amazon)throw Error('订单分页超限，保留原同步进度')
        console.warn(`[Sync ${platformCode}] 已达最大分页限制 (${MAX_PAGES})，停止拉取（共 ${allOrders.length} 条）`);
        hasMore = false;
      }
    }
    
    // 网络分页期间配置可能被停用或换绑，旧响应不得推进新凭据的进度。
    await checkSource?.()
    // 6. 处理每个订单（按 B2B / RETAIL 分流）
    let synced = 0;
    let failed = 0;
    
    const pinned=binding
    const notifications:UnifiedOrder[]=[]
    for (const order of allOrders) {
      try {
        if(pinned&&order.platformCode!=='amazon')throw Error('美站调度收到其他平台订单')
        const created=pinned?await prisma.$transaction(async tx=>{
          await lockBinding(tx,pinned)
          return processRetailOrder(order,effectiveMarketplaceId,config.credentials.sellerId,tx,pinned.shopId)
        }):await processSingleOrder(order,config)
        if(created)notifications.push(order);
        synced++;
      } catch (error) {
        failed++;
        const errorMsg = amazon?syncDiagnostic(platformCode,error):`订单 ${order.platformOrderId} 同步失败：${error instanceof Error ? error.message : String(error)}`;
        errors.push(errorMsg);
        console.error(`[Sync ${platformCode}] ${errorMsg}`);
      }
    }
    
    // 7. 更新平台配置（仅在同步成功后更新 lastSyncAt，避免失败时丢失订单）
    const syncStatus = errors.length > 0 && synced > 0 ? 'partial' : errors.length > 0 ? 'failed' : 'success';
    
    // Amazon 只推进至完整成功的查询上界，失败后重放。
    const advance=amazon?syncStatus==='success':syncStatus!=='failed'
    const saveProgress=(tx:Prisma.TransactionClient)=>tx.platformSyncConfig.update({
      where:checkpoint,
      data:{lastSyncStatus:syncStatus,...(advance?{lastSyncAt:amazon?cutoff:new Date()}:{})}
    })
    if(pinned){
      await prisma.$transaction(async tx=>{
        await lockBinding(tx,pinned)
        await verifiedAmazonShop(effectiveMarketplaceId,config.credentials.sellerId,tx)
        await saveProgress(tx)
      })
    }else await saveProgress(prisma)

    // 8. 更新同步日志
    const durationMs = Date.now() - startTime;
    await prisma.platformSyncLog.update({
      where: { id: syncLog.id },
      data: {
        status: errors.length > 0 && synced > 0 ? 'partial' : errors.length > 0 ? 'failed' : 'success',
        ordersFound: allOrders.length,
        ordersSynced: synced,
        ordersFailed: failed,
        retryCount: totalRetryCount,
        errorMessage: errors.length > 0 ? errors.join('\n') : null,
        completedAt: new Date(),
        durationMs,
      },
    });
    
    // 9. 如果有新订单，通知业务员
    if (notifications.length) {
      await notifySalesRep(platformCode, notifications);
    }
    
    return {
      platformCode,
      status: errors.length > 0 && synced > 0 ? 'partial' : errors.length > 0 ? 'failed' : 'success',
      ordersFound: allOrders.length,
      ordersSynced: synced,
      ordersFailed: failed,
      errors: errors.length > 0 ? errors : undefined,
      durationMs,
    };
    
  } catch (error) {
    // 记录错误
    const durationMs = Date.now() - startTime;
    await prisma.platformSyncLog.update({
      where: { id: syncLog.id },
      data: {
        status: 'failed',
        retryCount: totalRetryCount,
        errorMessage: syncDiagnostic(platformCode,error),
        completedAt: new Date(),
        durationMs,
      },
    });
    
    if(platformCode==='amazon')throw Error(syncDiagnostic(platformCode,error))
    throw error;
  } finally {
    // 释放互斥锁
    syncingPlatforms.delete(lockKey);
  }
}

/**
 * 处理单个订单：按平台性质分流
 *
 * - 零售单（amazon/tiktok/shopify）→ PlatformOrder 镜像表
 * - B2B 单（alibaba 等）→ B2B Order 表（+ 客户关联/创建）
 *
 * @param order 统一订单
 * @param config 平台配置
 */
async function processSingleOrder(
  order: UnifiedOrder,
  config: PlatformConfig
): Promise<boolean> {
  if (isRetailPlatform(order.platformCode)) {
    return processRetailOrder(order, config.marketplaceId || '',order.platformCode==='amazon'?config.credentials.sellerId:undefined);
  }
  await processB2BOrder(order);
  return true;
}

type OrderBinding={shopId:string;shopVersion:Date;configId:string;configVersion:Date}

// 只在写单时锁定已核对的配置和店铺，平台分页请求不持锁。
async function lockBinding(tx:Prisma.TransactionClient,b:OrderBinding){
  const locked=await tx.$queryRaw<{id:string}[]>`SELECT a.id FROM platform_sync_configs c, platform_accounts a
    WHERE c.id=${b.configId} AND c.enabled AND NOT c."isSyncing" AND c."updatedAt"=${b.configVersion}
      AND a.id=${b.shopId} AND a."isActive" AND NOT a."isTest" AND a."updatedAt"=${b.shopVersion}
    FOR SHARE OF c,a`
  if(locked.length!==1)throw Error('写入时订单配置或店铺版本变化')
}

async function verifiedAmazonShop(marketplaceId:string,sellerId:string,tx:Prisma.TransactionClient=prisma){
  const shops=await tx.platformAccount.findMany({
    where:{platformType:'AMAZON',accountId:marketplaceId},
    select:{id:true,isActive:true,isTest:true,shopId:true,updatedAt:true},take:2
  })
  if(shops.length!==1||!shops[0].isActive||shops[0].isTest||shops[0].shopId!==sellerId||sellerId===marketplaceId)
    throw Error('亚马逊店铺归属不唯一或不匹配')
  return shops[0]
}

/**
 * 零售单：只写 PlatformOrder 镜像表
 *
 * 刻意不做的事：
 * - 不创建 Customer（零售买家不是 B2B 客户主数据）
 * - 不创建 Order（B2B 账套只保留阿里国际站等 B2B 单）
 */
async function processRetailOrder(order: UnifiedOrder, marketplaceId: string,sellerId?:string,tx:Prisma.TransactionClient=prisma,expectedShop?:string): Promise<boolean> {
  if (marketplaceId && order.marketplaceId && marketplaceId !== order.marketplaceId)
    throw Error('订单归属站点与同步配置不符');
  marketplaceId = marketplaceId || order.marketplaceId || '';
  const platformAccountId = sellerId ? (await verifiedAmazonShop(marketplaceId,sellerId,tx)).id : await ensurePlatformAccount(order.platformCode, marketplaceId);
  if(expectedShop&&expectedShop!==platformAccountId)throw Error('订单店铺版本变化')
  const saved=await tx.platformOrder.upsert({
    select:{syncVersion:true},
    where: {...retailScope(order.platformCode, order.platformOrderId, platformAccountId, marketplaceId || null),...(sellerId?{OR:[{sellerId:null},{sellerId}]}:{})},
    create: {...mapUnifiedOrderToPlatformOrder(order, platformAccountId, marketplaceId || undefined),sellerId},
    update: {...mapUnifiedOrderToPlatformOrderUpdate(order, marketplaceId || undefined),sellerId},
  });
  return saved.syncVersion===1;
}

/**
 * B2B 单：写 B2B Order 表（保持原有行为）
 */
async function processB2BOrder(order: UnifiedOrder): Promise<void> {
  // 1. 检查订单是否已存在（根据 platformOrderId 和 sourcePlatform）
  const existingOrder = await prisma.order.findFirst({
    where: {
      platformOrderId: order.platformOrderId,
      sourcePlatform: order.platformCode,
    },
  });
  
  if (existingOrder) {
    // 订单已存在，更新状态（幂等性检查）
    const newStatus = updateOrderStatus(existingOrder.status, order.status);
    
    if (newStatus !== existingOrder.status) {
      await prisma.order.update({
        where: { id: existingOrder.id },
        data: { status: newStatus },
      });
    }
    return;
  }
  
  // 2. 查找或创建客户（仅 B2B 单允许）
  const customerId = await findOrCreateCustomer(order);
  
  // 3. 创建 ERP 订单
  const orderData = mapUnifiedOrderToERP(order, customerId);
  
  await prisma.order.create({
    data: orderData,
  });
}

// ============================================
// 平台账号（PlatformOrder 的外键依赖）
// ============================================

/** 平台账号缓存：platformCode@marketplaceId → PlatformAccount.id */
const platformAccountCache = new Map<string, string>();

/**
 * 确保平台账号存在（PlatformOrder.platformAccountId 为必填外键）
 *
 * 注：这是平台连接账号（店铺维度），不是客户主数据。
 */
async function ensurePlatformAccount(platformCode: string, marketplaceId: string): Promise<string> {
  const cacheKey = `${platformCode}@${marketplaceId}`;
  const cached = platformAccountCache.get(cacheKey);
  if (cached) return cached;
  
  const platformType = resolvePlatformType(platformCode);
  const adapter = platformRegistry.get(platformCode);
  const platformName = adapter?.platformName || platformCode;
  const accountKey = marketplaceId || platformCode;
  
  const existing = await prisma.platformAccount.findFirst({
    where: { platformType, accountId: accountKey },
    orderBy: { createdAt: 'asc' },
  });
  
  if (existing) {
    platformAccountCache.set(cacheKey, existing.id);
    return existing.id;
  }
  
  const created = await prisma.platformAccount.create({
    data: {
      platformType,
      platformName,
      accountName: marketplaceId ? `${platformName} (${marketplaceId})` : platformName,
      accountId: accountKey,
      shopId: initialShopId(platformCode, marketplaceId),
      region: marketplaceId || null,
      isActive: true,
    },
  });
  
  platformAccountCache.set(cacheKey, created.id);
  return created.id;
}

/**
 * 查找或创建客户（仅用于 B2B 单）
 * 
 * 策略：
 * 1. 优先匹配邮箱
 * 2. 其次匹配公司名称
 * 3. 最后自动创建新客户
 */
async function findOrCreateCustomer(order: UnifiedOrder): Promise<string> {
  const customerInfo = order.customer;
  
  // 1. 尝试通过邮箱查找
  if (customerInfo.email) {
    const existingCustomer = await prisma.customer.findFirst({
      where: { email: customerInfo.email },
    });
    
    if (existingCustomer) {
      return existingCustomer.id;
    }
  }
  
  // 2. 尝试通过公司名称查找
  if (customerInfo.companyName) {
    const existingCustomer = await prisma.customer.findFirst({
      where: { companyName: customerInfo.companyName },
    });
    
    if (existingCustomer) {
      return existingCustomer.id;
    }
  }
  
  // 3. 创建新客户
  // 如果没有公司名称，使用默认名称 "平台-客户-ID"
  const companyName = customerInfo.companyName || `${order.platformCode.toUpperCase()}-Customer-${order.platformOrderId}`;
  
  const newCustomer = await prisma.customer.create({
    data: {
      companyName,
      contactName: customerInfo.contactName || undefined,
      email: customerInfo.email || undefined,
      phone: customerInfo.phone || undefined,
      country: customerInfo.country || undefined,
      address: customerInfo.address || order.shippingInfo?.address || undefined,
      source: order.platformCode.toUpperCase(), // 标记来源
      status: 'ACTIVE', // 默认状态
    },
  });
  
  return newCustomer.id;
}

/**
 * 通知业务员新订单
 * 
 * @param platformCode 平台代码
 * @param orders 新订单列表
 */
async function notifySalesRep(platformCode: string, orders: UnifiedOrder[]): Promise<void> {
  const retail = isRetailPlatform(platformCode);
  const entityType = retail ? 'PlatformOrder' : 'Order';
  
  // 创建审计日志记录作为通知
  for (const order of orders) {
    try {
      await prisma.auditLog.create({
        data: {
          action: 'SYNC_NOTIFICATION',
          entityType,
          entityId: order.platformOrderId,
          details: {
            platformCode,
            orderNo: order.orderNo,
            totalAmount: order.totalAmount,
            currency: order.currency,
            customerName: order.customer.contactName || order.customer.companyName || '未知',
            message: `${retail ? '新零售订单' : '新订单'}同步：${order.orderNo}，金额：${order.totalAmount} ${order.currency}`,
          },
        },
      });
    } catch (error) {
      console.error(`[Sync ${platformCode}] 创建通知审计日志失败：`, syncDiagnostic(platformCode,error));
    }
  }

  console.log(`[Sync ${platformCode}] 📢 已创建 ${orders.length} 条同步通知审计日志（entityType=${entityType}）`);
}
