/**
 * Amazon SP-API 平台适配器
 *
 * 对接 Amazon Selling Partner API（自用 / 私人开发者模式）。
 *
 * 认证链路：
 * 1. LWA（Login with Amazon）：refresh_token → access_token（1 小时有效，自动缓存复用）
 *    POST https://api.amazon.com/auth/o2/token
 * 2. AWS SigV4 签名：SP-API 网关（execute-api）要求每个请求带 IAM 签名
 *    （私人应用直接用 IAM User 的 AccessKey/SecretKey 签即可，无需 STS）
 *
 * 已实现的只读接口（第一期）：
 * - GET /orders/v0/orders            订单列表（分页 NextToken）
 * - GET /orders/v0/orders/{id}       订单详情
 * - GET /orders/v0/orders/{id}/orderItems  订单明细
 * - GET /fba/inventory/v1/summaries  FBA 库存汇总
 * - GET /listings/2021-08-01/items/{sellerId} 在售清单（需 sellerId）
 *
 * credentials（PlatformConfig.credentials 传入的键）：
 * - lwaClientId       LWA Client ID（开发者中心 App 卡片）
 * - lwaClientSecret   LWA Client Secret
 * - lwaRefreshToken   self-authorize 拿到的 refresh_token（1 年有效）
 * - awsAccessKeyId    IAM User AccessKey（用于 SigV4 签名）
 * - awsSecretAccessKey IAM User SecretKey
 * - marketplaceId     站点 ID，默认 ATVPDKIKX0DER（美国）
 * - region            区域代码 na/eu/fe，默认 na
 * - sellerId          卖家 ID（listings 接口需要，形如 A1B2C3D4E5F6G7）
 *
 * @see https://developer-docs.amazon.com/sp-api
 */

import crypto from 'crypto';
import { BasePlatformAdapter } from './base';
import {
  PlatformConfig,
  UnifiedOrder,
  FetchOrdersParams,
  AuthResult,
  UnifiedInventorySnapshot,
  UnifiedListingSnapshot,
} from '../types';

// ============================================
// 常量
// ============================================

const LWA_TOKEN_URL = 'https://api.amazon.com/auth/o2/token';

const REGION_MAP: Record<string, { endpoint: string; awsRegion: string }> = {
  na: { endpoint: 'https://sellingpartnerapi-na.amazon.com', awsRegion: 'us-east-1' },
  eu: { endpoint: 'https://sellingpartnerapi-eu.amazon.com', awsRegion: 'eu-west-1' },
  fe: { endpoint: 'https://sellingpartnerapi-fe.amazon.com', awsRegion: 'us-west-2' },
};

const DEFAULT_MARKETPLACE = 'ATVPDKIKX0DER'; // 美国站

/** Amazon 订单状态 → ERP 统一状态映射 */
const ORDER_STATUS_MAP: Record<string, string> = {
  Pending: 'PENDING_PAYMENT',
  Unshipped: 'PENDING_SHIPMENT',
  PartiallyShipped: 'PARTIAL_SHIPPED',
  Shipped: 'SHIPPED',
  Delivered: 'DELIVERED',
  Canceled: 'CANCELLED',
  Unfulfillable: 'EXCEPTION',
  InvoiceUnconfirmed: 'PENDING_PAYMENT',
  PendingAvailability: 'PENDING_PAYMENT',
};

// ============================================
// 类型定义
// ============================================

interface SpApiCredentials {
  lwaClientId: string;
  lwaClientSecret: string;
  lwaRefreshToken: string;
  /** 可选：新版 SP-API 已支持 LWA-only 调用，配置后才附加 SigV4 签名头 */
  awsAccessKeyId?: string;
  awsSecretAccessKey?: string;
  marketplaceId: string;
  region: { endpoint: string; awsRegion: string };
  sellerId?: string;
}

interface LwaTokenCache {
  accessToken: string;
  expiresAt: number; // epoch ms
}

// ============================================
// 适配器实现
// ============================================

export class AmazonAdapter extends BasePlatformAdapter {
  readonly platformCode = 'amazon';
  readonly platformName: string = 'Amazon';
  /** Amazon 零售单写入 PlatformOrder 镜像表，不进 B2B Order 表 */
  readonly orderKind = 'RETAIL' as const;

  /** LWA access_token 缓存（按 refreshToken 区分） */
  private tokenCache = new Map<string, LwaTokenCache>();

  /** 订单翻页状态缓存（NextToken 续页，跨 fetchOrders 调用保持） */
  private orderPageState = new WeakMap<FetchOrdersParams, { config: PlatformConfig; page: number; seen: Set<string>; nextToken?: string }>();

  // ------------------------------------------
  // 凭证解析
  // ------------------------------------------

  private resolveCredentials(config: PlatformConfig): SpApiCredentials {
    const c = config.credentials || {};
    if(config.marketplaceId && c.marketplaceId && config.marketplaceId!==c.marketplaceId)
      throw new Error('亚马逊站点配置不一致');
    const regionKey = (c.region || 'na').toLowerCase();
    const region = REGION_MAP[regionKey];
    if (!region) {
      throw this.handleError(new Error(`不支持的 region: ${regionKey}（可选 na/eu/fe）`), '凭证解析');
    }
    const missing = ['lwaClientId', 'lwaClientSecret', 'lwaRefreshToken']
      .filter(k => !c[k]);
    if (missing.length > 0) {
      throw this.handleError(new Error(`缺少凭证字段: ${missing.join(', ')}`), '凭证解析');
    }
    return {
      lwaClientId: c.lwaClientId,
      lwaClientSecret: c.lwaClientSecret,
      lwaRefreshToken: c.lwaRefreshToken,
      awsAccessKeyId: c.awsAccessKeyId,
      awsSecretAccessKey: c.awsSecretAccessKey,
      marketplaceId: config.marketplaceId || c.marketplaceId || DEFAULT_MARKETPLACE,
      region,
      sellerId: c.sellerId,
    };
  }

  // ------------------------------------------
  // LWA 认证
  // ------------------------------------------

  async authenticate(config: PlatformConfig): Promise<AuthResult> {
    try {
      const creds = this.resolveCredentials(config);
      const accessToken = await this.getLwaAccessToken(creds);
      // 用一个低危只读调用验证权限是否到位
      await this.spApiRequest(creds, accessToken, 'GET', '/orders/v0/orders', {
        MarketplaceIds: creds.marketplaceId,
        MaxResultsPerPage: '1',
        CreatedAfter: new Date(Date.now() - 7 * 86400000).toISOString(),
      });
      return { success: true, accessToken };
    } catch (error) {
      this.log('error', '认证失败', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 获取 LWA access_token（带缓存，提前 5 分钟续期） */
  private async getLwaAccessToken(creds: SpApiCredentials): Promise<string> {
    const cached = this.tokenCache.get(creds.lwaRefreshToken);
    if (cached && cached.expiresAt > Date.now() + 5 * 60 * 1000) {
      return cached.accessToken;
    }
    const res = await fetch(LWA_TOKEN_URL, {
      redirect:'error',signal:AbortSignal.timeout(30000),
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: creds.lwaRefreshToken,
        client_id: creds.lwaClientId,
        client_secret: creds.lwaClientSecret,
      }).toString(),
    });
    if (!res.ok) {
      throw this.handleError(new Error(`LWA token 获取失败 HTTP ${res.status}`), 'LWA 认证');
    }
    const data = await res.json() as { access_token: string; expires_in?: number };
    const expiresIn = (data.expires_in || 3600) * 1000;
    this.tokenCache.set(creds.lwaRefreshToken, {
      accessToken: data.access_token,
      expiresAt: Date.now() + expiresIn,
    });
    return data.access_token;
  }

  // ------------------------------------------
  // AWS SigV4 签名
  // ------------------------------------------

  private hmac(key: crypto.BinaryLike, data: string): Buffer {
    return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
  }

  private sha256Hex(data: string): string {
    return crypto.createHash('sha256').update(data, 'utf8').digest('hex');
  }

  /** 对请求做 SigV4 签名，返回需要附加的请求头 */
  private signRequest(
    creds: SpApiCredentials,
    method: string,
    host: string,
    path: string,
    query: Record<string, string>,
  ): Record<string, string> {
    const service = 'execute-api';
    const now = new Date();
    const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); // yyyyMMddTHHmmssZ
    const dateStamp = amzDate.slice(0, 8);

    const sortedKeys = Object.keys(query).sort();
    const canonicalQuery = sortedKeys
      .map(k => `${encodeURIComponent(k)}=${encodeURIComponent(query[k])}`)
      .join('&');

    const payloadHash = this.sha256Hex('');
    const canonicalHeaders =
      `host:${host}\n` +
      `x-amz-date:${amzDate}\n`;
    const signedHeaders = 'host;x-amz-date';
    const canonicalRequest = [
      method, path || '/', canonicalQuery, canonicalHeaders, signedHeaders, payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${creds.region.awsRegion}/${service}/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256', amzDate, credentialScope, this.sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = this.hmac(`AWS4${creds.awsSecretAccessKey}`, dateStamp);
    const kRegion = this.hmac(kDate, creds.region.awsRegion);
    const kService = this.hmac(kRegion, service);
    const kSigning = this.hmac(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

    return {
      'x-amz-date': amzDate,
      Authorization:
        `AWS4-HMAC-SHA256 Credential=${creds.awsAccessKeyId}/${credentialScope}, ` +
        `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
  }

  // ------------------------------------------
  // SP-API 请求封装
  // ------------------------------------------

  private async spApiRequest(
    creds: SpApiCredentials,
    accessToken: string,
    method: string,
    path: string,
    query: Record<string, string> = {},
    retryCount = 0,
  ): Promise<any> {
    const url = new URL(`${creds.region.endpoint}${path}`);
    // 新版 SP-API 支持 LWA-only 调用；仅当配置了 IAM 凭证时才附加 SigV4 签名头
    const hasIam = Boolean(creds.awsAccessKeyId && creds.awsSecretAccessKey);
    const authHeaders = hasIam
      ? this.signRequest(creds, method, url.host, path, query)
      : {};
    Object.entries(query).forEach(([k, v]) => url.searchParams.set(k, v));

    const res = await fetch(url.toString(), {
      redirect:'error',signal:AbortSignal.timeout(30000),
      method,
      headers: {
        ...authHeaders,
        'x-amz-access-token': accessToken,
        'Content-Type': 'application/json',
      },
    });
    if (res.status === 429) {
      // 限流：指数退避（Orders 接口恢复速率约 1 次/分钟，固定 2 秒重试永远打不出令牌桶）
      const maxRetries = 10;
      if (retryCount >= maxRetries) {
        throw this.handleError(new Error(`SP-API ${method} 限流超过 ${maxRetries} 次重试`), 'API 请求');
      }
      const retryAfter=res.headers.get('retry-after')
      const delay=retryAfter&&/^\d+$/.test(retryAfter)?Number(retryAfter)*1000:retryAfter?Date.parse(retryAfter)-Date.now():0
      if(delay>120000)throw new Error('SP-API 限流，稍后重新读取')
      const waitMs = Math.max(Number.isFinite(delay)?delay:0,Math.min(2000 * Math.pow(2, retryCount), 60000));
      this.log('warn', `SP-API 限流 (429)，${waitMs / 1000} 秒后第 ${retryCount + 1} 次重试`);
      await new Promise(r => setTimeout(r, waitMs));
      return this.spApiRequest(creds, accessToken, method, path, query, retryCount + 1);
    }
    if (!res.ok) {
      throw this.handleError(new Error(`SP-API ${method} HTTP ${res.status}`), 'API 请求');
    }
    return res.json();
  }

  private async authedRequest(
    config: PlatformConfig,
    method: string,
    path: string,
    query: Record<string, string> = {},
  ): Promise<{ data: any; creds: SpApiCredentials }> {
    const creds = this.resolveCredentials(config);
    const accessToken = await this.getLwaAccessToken(creds);
    const data = await this.spApiRequest(creds, accessToken, method, path, query);
    return { data, creds };
  }

  // ------------------------------------------
  // 订单同步
  // ------------------------------------------

  async fetchOrders(params: FetchOrdersParams, config: PlatformConfig): Promise<UnifiedOrder[]> {
    try {
      const creds = this.resolveCredentials(config);
      const accessToken = await this.getLwaAccessToken(creds);

      const createdAfter = (params.createdAtStart || new Date(Date.now() - 30 * 86400000)).toISOString();

      const pageNum = params.page || 1;
      const state = pageNum===1 ? undefined : this.orderPageState.get(params)
      if(pageNum>1 && (!state || state.page+1!==pageNum || state.config!==config || !state.nextToken))
        throw Error('订单分页上下文失效')
      const seen=state?.seen??new Set<string>()
      const query: Record<string, string> = {};
      if (state?.nextToken) {
        query.NextToken = state.nextToken;
      } else {
        query.MarketplaceIds = creds.marketplaceId;
        query.CreatedAfter = createdAfter;
        query.MaxResultsPerPage = String(Math.min(params.pageSize || 50, 100));
        // SP-API 硬性规则：CreatedBefore 必须早于当前时间 2 分钟以上，否则 400
        if (params.createdAtEnd) {
          const clamped = Math.min(params.createdAtEnd.getTime(), Date.now() - 3 * 60 * 1000);
          query.CreatedBefore = new Date(clamped).toISOString();
        }
        if (params.status) query.OrderStatuses = params.status;
      }

      const data = await this.spApiRequest(creds, accessToken, 'GET', '/orders/v0/orders', query);
      const payload = data.payload || data;
      if(data.errors?.length||!Array.isArray(payload.Orders)||payload.Orders.some((o:any)=>
        !o?.AmazonOrderId||o.MarketplaceId!==creds.marketplaceId||!Number.isFinite(Date.parse(o.PurchaseDate))))
        throw Error('订单列表不完整或站点不符')
      const orders: UnifiedOrder[] = payload.Orders.map((o: any) => this.mapOrder(o));
      const nextToken=payload.NextToken
      if(nextToken!=null && (typeof nextToken!=='string'||!nextToken.trim()||seen.has(nextToken)))
        throw Error('订单分页游标异常')
      if(nextToken)seen.add(nextToken)
      params.hasMore=!!nextToken
      this.orderPageState.set(params,{config,page:pageNum,seen,nextToken})
      return orders;
    } catch (error) {
      throw this.handleError(error, 'fetchOrders');
    }
  }

  async fetchOrderDetail(orderId: string, config: PlatformConfig, strictUs=false): Promise<UnifiedOrder> {
    try {
      // 严格核验订单归属。所有分页都通过后才将明细交给调用者。
      if(!/^\d{3}-\d{7}-\d{7}$/.test(orderId))throw Error('订单编号格式错误')
      const path='/orders/v0/orders/'+orderId
      const {data:orderData,creds}=await this.authedRequest(config,'GET',path)
      const order=orderData.payload??orderData
      if(order.AmazonOrderId!==orderId||order.MarketplaceId!==creds.marketplaceId)throw Error('订单或站点归属不符')
      const usd=(amount:any)=>amount?.CurrencyCode==='USD'&&typeof amount.Amount==='string'&&/^\d+(?:\.\d{1,2})?$/.test(amount.Amount)
      if(strictUs&&(creds.marketplaceId!==DEFAULT_MARKETPLACE||orderData.errors?.length||
        order.OrderStatus!=='Shipped'||!usd(order.OrderTotal)||!Number.isFinite(Date.parse(order.PurchaseDate))))
        throw Error('美站已发货订单头不完整')
      const unified=this.mapOrder(order)
      const tokens=new Set<string>(),ids=new Set<string>()
      let next:string|undefined
      do{
        const {data}=await this.authedRequest(config,'GET',path+'/orderItems',next?{NextToken:next}:{})
        const page=data.payload??data
        if(page.AmazonOrderId!==orderId||!Array.isArray(page.OrderItems))throw Error('订单行归属或格式异常')
        if(strictUs&&data.errors?.length)throw Error('订单行读取异常')
        for(const item of page.OrderItems){
          if(strictUs&&(!usd(item?.ItemPrice)||!item.SellerSKU?.trim()||!item.ASIN?.trim()))
            throw Error('订单行缺少商品或价格')
          if(typeof item?.OrderItemId!=='string'||!item.OrderItemId.trim()||ids.has(item.OrderItemId)||
             !Number.isSafeInteger(item.QuantityOrdered)||item.QuantityOrdered<=0)throw Error('订单行编号重复或数量异常')
          ids.add(item.OrderItemId)
          unified.items.push(this.mapOrderItem(item,order))
        }
        next=page.NextToken
        if(next!=null){
          if(typeof next!=='string'||!next.trim()||tokens.has(next)||tokens.size>=99)throw Error('订单行分页异常')
          tokens.add(next)
        }
      }while(next)
      if(strictUs&&(!unified.items.length||unified.items.reduce((n,i)=>n+i.quantity,0)!==order.NumberOfItemsShipped))
        throw Error('发货件数与行项目不符')
      return unified;
    } catch (error) {
      throw this.handleError(error, 'fetchOrderDetail');
    }
  }

  // ------------------------------------------
  // 库存与清单（第一期只读扩展）
  // ------------------------------------------

  /** 全量镜像必须取完所有页，不能用不完整的结果清理本地 SKU。 */
  async fetchFbaInventory(config: PlatformConfig): Promise<any[]> {
    const {marketplaceId}=this.resolveCredentials(config)
    const query:Record<string,string>={marketplaceIds:marketplaceId,granularityType:'Marketplace',granularityId:marketplaceId,details:'true'}
    const rows:any[]=[]
    const tokens=new Set<string>()
    for(let page=0;page<100;page++){
      const {data}=await this.authedRequest(config,'GET','/fba/inventory/v1/summaries',query)
      const payload=data?.payload
      if(!Array.isArray(payload?.inventorySummaries)||data.errors?.length||
         payload.granularity?.granularityId!==marketplaceId||payload.granularity?.granularityType!=='Marketplace')
        throw Error('FBA 库存响应不完整或站点不符')
      rows.push(...payload.inventorySummaries)
      const next=data.pagination?.nextToken
      if(next==null)return rows
      if(typeof next!=='string'||!next.trim()||tokens.has(next))throw Error('FBA 分页游标异常')
      tokens.add(next)
      query.nextToken=next
    }
    throw Error('FBA 库存分页未完成')
  }

  /** 美站财务流水只读核对。状态变更或重复键冲突时放弃整个快照。 */
  async fetchUsFinanceAudit(config: PlatformConfig, start: Date, end: Date) {
    const {marketplaceId,sellerId}=this.resolveCredentials(config)
    if(marketplaceId!==DEFAULT_MARKETPLACE || !(end>start) || +end- +start>30*86400000)
      throw Error('财务核对站点或时间范围异常')
    const query:Record<string,string>={marketplaceId,postedAfter:start.toISOString(),postedBefore:end.toISOString()}
    const tokens=new Set<string>()
    const seen=new Map<string,string>()
    const rows:Array<{orderId:string|null,postedAt:number,seller:string,balanced:boolean,status:string,type:string,commissionLines:{sku:string,asin:string,quantity:number,cents:number}[]|null,fees:{commission:boolean,fba:boolean,other:boolean,nestedMismatch:boolean}}>=[]
    const cents=(amount:any)=>{
      const n=amount?.currencyAmount
      if(amount?.currencyCode!=='USD'||typeof n!=='number'||!Number.isSafeInteger(Math.round(n*100))||
        Math.abs(n*100-Math.round(n*100))>1e-6) throw Error('财务币种或金额异常')
      return Math.round(n*100)
    }
    for(let page=0;page<100;page++){
      const {data}=await this.authedRequest(config,'GET','/finances/2024-06-19/transactions',query)
      const payload=data?.payload
      if(data?.errors?.length||!Array.isArray(payload?.transactions))throw Error('财务响应不完整')
      for(const t of payload.transactions){
        const meta=t?.sellingPartnerMetadata
        const seller=meta?.sellingPartnerId
        const id=t?.transactionId
        if(typeof id!=='string'||!id.trim()||typeof seller!=='string'||!seller.trim()||
          (sellerId&&seller!==sellerId)||meta.marketplaceId!==marketplaceId||
          (t.marketplaceDetails?.marketplaceId && t.marketplaceDetails.marketplaceId!==marketplaceId)||
          !(Date.parse(t.postedDate)>=+start && Date.parse(t.postedDate)<=+end))
          throw Error('财务流水归属异常')
        const snapshot=JSON.stringify(t)
        if(seen.has(id)){
          if(seen.get(id)!==snapshot)throw Error('财务流水重复且内容冲突')
          continue
        }
        seen.set(id,snapshot)
        const ids=new Set<string>()
        for(const ref of t.relatedIdentifiers??[]){
          if(ref.relatedIdentifierName==='ORDER_ID'){
            if(typeof ref.relatedIdentifierValue!=='string'||!ref.relatedIdentifierValue.trim())throw Error('订单引用异常')
            ids.add(ref.relatedIdentifierValue)
          }
        }
        if(ids.size>1)throw Error('订单引用冲突')
        const total=cents(t.totalAmount)
        const parts=t.breakdowns??[]
        if(!Array.isArray(parts))throw Error('财务分项异常')
        // 仅核对费用的覆盖情况。父项与子项不能相加，退款也不抵销原始费用记录。
        const fees={commission:false,fba:false,other:false,nestedMismatch:false}
        let commissions:number[]=[]
        function inspect(parts:any[],depth:number){
          if(depth>12)throw Error('财务分项层级异常')
          let sum=0
          for(const part of parts){
            const value=cents(part.breakdownAmount)
            sum+=value
            if(!Number.isSafeInteger(sum))throw Error('财务分项合计超限')
            const children=part.breakdowns??[]
            if(!Array.isArray(children))throw Error('财务子项异常')
            const name=String(part.breakdownType??'')
            if(name==='Commission'){fees.commission=true;commissions.push(value)}
            else if(/^FBA.*Fee$/.test(name))fees.fba=true
            else if(!children.length&&/Fees?$/.test(name))fees.other=true
            if(children.length){
              if(inspect(children,depth+1)!==value)fees.nestedMismatch=true
            }
          }
          return sum
        }
        const balanced=parts.length>0&&inspect(parts,0)===total
        // 商品行与交易汇总是两种视角，逐行核对，不再计入交易总额。
        const lines=[]
        if(!Array.isArray(t.items??[]))throw Error('财务商品列表异常')
        for(const item of t.items??[]){
          commissions=[]
          const sub=item.breakdowns??[]
          if(!Array.isArray(sub))throw Error('财务商品分项异常')
          if(sub.length){
            const line=inspect(sub,0)
            if(item.totalAmount&&line!==cents(item.totalAmount))fees.nestedMismatch=true
            const contexts=item.contexts?.filter((c:any)=>c?.contextType==='ProductContext')??[]
            const product=contexts[0]
            if(item.totalAmount&&contexts.length===1&&typeof product.sku==='string'&&product.sku.trim()&&
              typeof product.asin==='string'&&product.asin.trim()&&Number.isSafeInteger(product.quantityShipped)&&
              product.quantityShipped>0&&commissions.length===1&&commissions[0]<=0){
              lines.push({sku:product.sku,asin:product.asin,quantity:product.quantityShipped,cents:-commissions[0]})
            }
          }
        }
        rows.push({orderId:[...ids][0]??null,postedAt:Date.parse(t.postedDate),seller,balanced,fees,commissionLines:lines.length&&lines.length===t.items.length?lines:null,status:t.transactionStatus,type:t.transactionType})
      }
      const token=payload.nextToken
      if(token==null||token==='')return rows
      if(typeof token!=='string'||tokens.has(token))throw Error('财务分页异常')
      tokens.add(token)
      query.nextToken=token
    }
    throw Error('财务流水超出核对页数限制')
  }

  /** 在售 Listing 清单（需要 credentials.sellerId） */
  async fetchListings(config: PlatformConfig, pageToken?: string): Promise<{ items: any[]; nextToken?: string }> {
    const creds = this.resolveCredentials(config);
    if (!creds.sellerId||!/^[A-Z0-9]{2,32}$/.test(creds.sellerId)) {
      throw this.handleError(new Error('fetchListings 需要 credentials.sellerId'), '参数校验');
    }
    const query: Record<string, string> = { marketplaceIds: creds.marketplaceId, pageSize: '20' };
    if (pageToken) query.pageToken = pageToken;
    const { data } = await this.authedRequest(config, 'GET', `/listings/2021-08-01/items/${creds.sellerId}`, query);
    const payload = data.payload || data;
    const nextToken=payload.pagination?.nextToken
    if(!Array.isArray(payload.items)||data.errors?.length||
      (nextToken!=null&&(typeof nextToken!=='string'||!nextToken.trim())))throw Error('商品清单分页响应异常')
    return {items:payload.items,nextToken:nextToken??undefined};
  }

  // ------------------------------------------
  // 平台镜像快照（二期 BE-1）
  //
  // 适配器只负责「拿原始数据 + 映射成统一快照」，落库/日志由 sync/inventory-sync.ts 负责。
  // ------------------------------------------

  /** FBA 库存快照（复用 fetchFbaInventory，映射为统一快照行） */
  async fetchInventorySnapshots(config: PlatformConfig): Promise<UnifiedInventorySnapshot[]> {
    let raw: any[];
    try {
      raw = await this.fetchFbaInventory(config);
    } catch (error) {
      throw this.handleError(error, 'fetchInventorySnapshots');
    }

    const marketplaceId = config.marketplaceId || config.credentials?.marketplaceId || DEFAULT_MARKETPLACE;
    const rows: UnifiedInventorySnapshot[] = [];

    const seen=new Set<string>()
    function qty(value:unknown){
      if(typeof value!=='number'||!Number.isInteger(value)||value<0||value>2147483647)throw Error('FBA 库存数量缺失或无效')
      return value
    }
    for (const s of raw) {
      const sku = s?.sellerSku || s?.sellerSKU
      if(typeof sku!=='string'||!sku.trim()||seen.has(sku))throw Error('FBA 库存缺少 SKU 或归属重复')
      seen.add(sku)
      const d=s.inventoryDetails
      const availableQty=qty(d?.fulfillableQuantity)
      const inboundQty=qty(qty(d.inboundWorkingQuantity)+qty(d.inboundShippedQuantity)+qty(d.inboundReceivingQuantity))
      const reservedQty=qty(d.reservedQuantity?.totalReservedQuantity)
      const lastUpdated = s.lastUpdatedTime ? new Date(s.lastUpdatedTime) : null;

      rows.push({
        platformCode: this.platformCode,
        marketplaceId,
        sku,
        fnsku: s.fnSku || null,
        asin: s.asin || null,
        // 可售 = fulfillable（FBA 可履约量）；预留/在途单列，不混入可售
        availableQty,
        inboundQty,
        reservedQty,
        fcDetail: {
          condition: s.condition || null,
          totalQuantity: s.totalQuantity ?? null,
          unfulfillableQuantity: d.unfulfillableQuantity?.totalUnfulfillableQuantity ?? null,
          reservedBreakdown: d.reservedQuantity || null,
          lastUpdatedTime: s.lastUpdatedTime || null,
        },
        platformUpdatedAt: lastUpdated && !isNaN(lastUpdated.getTime()) ? lastUpdated : null,
      });
    }

    this.log('info', `FBA 库存快照映射 ${rows.length} 行（marketplace=${marketplaceId}）`);
    return rows;
  }

  /** Listing 快照（复用 fetchListings，逐页拉取后映射） */
  async fetchListingSnapshots(config: PlatformConfig, pageToken?: string): Promise<UnifiedListingSnapshot[]> {
    const marketplaceId = config.marketplaceId || config.credentials?.marketplaceId || DEFAULT_MARKETPLACE;
    const rows: UnifiedListingSnapshot[] = [];
    let token: string | undefined = pageToken;
    let page = 0;
    const MAX_PAGES = 50;
    const tokens=new Set<string>(pageToken?[pageToken]:[])
    const skus=new Set<string>()

    try {
      do {
        const { items, nextToken } = await this.fetchListings(config, token);
        for (const it of items || []) {
          const sku = it.sku;
          if(typeof sku!=='string'||!sku.trim()||skus.has(sku))throw Error('商品清单缺少 SKU 或 SKU 重复')
          skus.add(sku)
          const matches=(it.summaries??[]).filter((sm:any)=>sm?.marketplaceId===marketplaceId)
          if(matches.length!==1)throw Error('商品清单站点不匹配或不唯一')
          const summary=matches[0]
          const priceAttr =
            it.attributes?.purchasable_offer?.[0]?.our_price?.[0]?.schedule?.[0]?.value_with_tax;
          const priceValue = summary.price?.amount ?? priceAttr;
          const parsedPrice = priceValue === undefined || priceValue === null ? null : Number(priceValue);

          rows.push({
            platformCode: this.platformCode,
            marketplaceId,
            sku,
            asin: summary.asin || null,
            title: summary.itemName || it.attributes?.item_name?.[0]?.value || null,
            status: Array.isArray(it.status) ? it.status.join(',') : it.status || summary.status?.[0] || null,
            price: parsedPrice !== null && !isNaN(parsedPrice) ? parsedPrice : null,
            currency: summary.price?.currency || 'USD',
            rawPayload: {
              productType: it.productType || null,
              createdDate: it.createdDate || null,
              lastUpdatedDate: it.lastUpdatedDate || null,
              summaries: [summary],
            },
            platformUpdatedAt: it.lastUpdatedDate ? new Date(it.lastUpdatedDate) : null,
          });
        }
        token = nextToken;
        page++;
        if(token&&(page>=MAX_PAGES||tokens.has(token)))throw Error('商品清单翻页未完成')
        if(token)tokens.add(token)
        if (token) await this.rateLimit(300); // Listings API 限流约 5 次/秒，翻页保守限速
      } while (token && page < MAX_PAGES);
    } catch (error) {
      throw this.handleError(error, 'fetchListingSnapshots');
    }

    this.log('info', `Listing 快照映射 ${rows.length} 行（marketplace=${marketplaceId}, ${page} 页）`);
    return rows;
  }

  // ------------------------------------------
  // 数据映射
  // ------------------------------------------

  private mapOrder(o: any): UnifiedOrder {
    const total = parseFloat(o.OrderTotal?.Amount || '0');
    return {
      platformCode: this.platformCode,
      platformOrderId: o.AmazonOrderId,
      marketplaceId: o.MarketplaceId,
      orderNo: this.generateOrderNo(o.AmazonOrderId),
      status: ORDER_STATUS_MAP[o.OrderStatus] || o.OrderStatus || 'UNKNOWN',
      currency: o.OrderTotal?.CurrencyCode || 'USD',
      totalAmount: total,
      paidAmount: o.OrderStatus === 'Pending' ? 0 : total,
      createdAt: o.PurchaseDate ? new Date(o.PurchaseDate) : new Date(),
      updatedAt: o.LastUpdateDate ? new Date(o.LastUpdateDate) : new Date(),
      customer: {
        // 无受限角色时拿不到买家 PII，仅保留国家/城市级别信息
        companyName: o.BuyerInfo?.BuyerName || undefined,
        country: o.ShippingAddress?.CountryCode || undefined,
      },
      items: [],
      shippingInfo: {
        address: o.ShippingAddress
          ? [o.ShippingAddress.City, o.ShippingAddress.StateOrRegion, o.ShippingAddress.CountryCode]
              .filter(Boolean).join(', ')
          : undefined,
      },
      rawData: {
        fulfillmentChannel: o.FulfillmentChannel,   // AFN=FBA / MFN=自发货
        salesChannel: o.SalesChannel,
        shipmentServiceLevelCategory: o.ShipmentServiceLevelCategory,
        isBusinessOrder: o.IsBusinessOrder,
        isPrime: o.IsPrime,
      },
    };
  }

  private mapOrderItem(it: any, order: any): UnifiedOrder['items'][number] {
    const price = parseFloat(it.ItemPrice?.Amount || '0');
    const qty = it.QuantityOrdered || 1;
    return {
      platformProductId: it.ASIN || it.OrderItemId,
      productName: it.Title || '',
      sku: it.SellerSKU,
      quantity: qty,
      unitPrice: qty > 0 ? price / qty : price,
      amount: price,
      currency: it.ItemPrice?.CurrencyCode || order.OrderTotal?.CurrencyCode || 'USD',
    };
  }
}

export const amazonAdapter = new AmazonAdapter();
