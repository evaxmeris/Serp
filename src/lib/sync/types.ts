/**
 * 多平台订单同步框架 - 类型定义
 * 
 * 定义统一的订单格式和平台接口
 * 支持：阿里国际站、TikTok Shop、Amazon、Shopify 等
 */

// ============================================
// 统一订单格式（所有平台转换为这种格式）
// ============================================

export interface UnifiedOrder {
  // 平台信息
  platformCode: string;      // 'alibaba', 'tiktok', 'amazon', 'shopify'
  platformOrderId: string;   // 平台原始订单号
  marketplaceId?: string;    // 站点/市场 ID（如 Amazon marketplaceId）
  
  // 订单基本信息
  orderNo: string;           // ERP 订单号（由系统生成）
  status: string;            // 统一状态（见 OrderStatus 映射）
  currency: string;          // 币种
  totalAmount: number;       // 总金额
  paidAmount: number;        // 已付金额
  
  // 时间信息
  createdAt: Date;
  updatedAt: Date;
  
  // 客户信息
  customer: {
    email?: string;
    companyName?: string;
    contactName?: string;
    phone?: string;
    country?: string;
    address?: string;
  };
  
  // 订单明细
  items: UnifiedOrderItem[];
  
  // 物流信息
  shippingInfo?: {
    trackingNumber?: string;
    carrier?: string;
    address?: string;
  };
  
  // 备注
  sellerMemo?: string;
  buyerMemo?: string;
  
  // 原始数据（用于调试）
  rawData?: any;
}

export interface UnifiedOrderItem {
  platformProductId: string;
  productName: string;
  sku?: string;
  quantity: number;
  unitPrice: number;
  amount: number;
  currency: string;
  imageUrl?: string;
  specification?: string;
  unit?: string;
}

// ============================================
// 统一快照格式（二期 BE-1：平台镜像快照）
// ============================================

/**
 * 资源类型。
 * - orders：订单同步（走 executePlatformSync，B2B / RETAIL 分流）
 * - fbaInventory：平台库存快照 → PlatformInventorySnapshot
 * - listings：平台 Listing 快照 → PlatformListingSnapshot
 * - all：以上全部
 */
export type SyncResource = 'orders' | 'fbaInventory' | 'listings' | 'all';

export const SYNC_RESOURCES: SyncResource[] = ['orders', 'fbaInventory', 'listings', 'all'];

/** 统一的平台库存快照行（适配器负责把平台原始结构映射到这里） */
export interface UnifiedInventorySnapshot {
  platformCode: string;
  marketplaceId: string;
  sku: string;
  fnsku?: string | null;
  asin?: string | null;
  availableQty: number;
  inboundQty: number;
  reservedQty: number;
  /** 附加明细（FBA 的 inventoryDetails / 条件 / 平台更新时间等），落 jsonb */
  fcDetail?: Record<string, any> | null;
  /** 平台侧数据时间（可选） */
  platformUpdatedAt?: Date | null;
}

/** 统一的平台 Listing 快照行 */
export interface UnifiedListingSnapshot {
  platformCode: string;
  marketplaceId: string;
  sku: string;
  asin?: string | null;
  title?: string | null;
  status?: string | null;
  price?: number | null;
  currency?: string | null;
  rawPayload?: Record<string, any> | null;
  platformUpdatedAt?: Date | null;
}

// ============================================
// 平台适配器接口
// ============================================

/** 订单性质：B2B 批发单 / 零售单 */
export type OrderKind = 'B2B' | 'RETAIL';

export interface PlatformAdapter {
  // 平台标识
  readonly platformCode: string;  // 'alibaba', 'tiktok', 'amazon', 'shopify'
  readonly platformName: string;  // '阿里国际站', 'TikTok Shop', 'Amazon', 'Shopify'
  /**
   * 订单性质：
   * - 'B2B'：写入 B2B 的 Order 表（阿里国际站等批发订单）
   * - 'RETAIL'：写入 PlatformOrder 镜像表（Amazon/TikTok/Shopify 零售单），不建客户、不建 Order
   */
  readonly orderKind?: OrderKind;
  
  // 认证
  authenticate(config: PlatformConfig): Promise<AuthResult>;
  
  // 订单同步
  fetchOrders(params: FetchOrdersParams, config: PlatformConfig): Promise<UnifiedOrder[]>;
  fetchOrderDetail(orderId: string, config: PlatformConfig): Promise<UnifiedOrder>;

  // 可选：平台镜像快照（二期 BE-1）
  // 适配器负责把平台原始结构映射为统一快照；未实现的平台由同步层返回 NOT_SUPPORTED
  fetchInventorySnapshots?(config: PlatformConfig): Promise<UnifiedInventorySnapshot[]>;
  fetchListingSnapshots?(config: PlatformConfig, pageToken?: string): Promise<UnifiedListingSnapshot[]>;
  
  // 可选：Webhook 支持
  handleWebhook?(payload: any, config: PlatformConfig): Promise<UnifiedOrder | null>;
  
  // 可选：订单状态更新（从 ERP 推送到平台）
  updateOrderStatus?(orderId: string, status: string, config: PlatformConfig): Promise<void>;
}

// ============================================
// 认证相关
// ============================================

export interface AuthResult {
  success: boolean;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: Date;
  error?: string;
}

// ============================================
// 查询参数
// ============================================

export interface FetchOrdersParams {
  /** 由游标型适配器回填。一次同步复用同一参数对象。 */
  hasMore?: boolean;
  page?: number;
  pageSize?: number;
  status?: string;
  createdAtStart?: Date;
  createdAtEnd?: Date;
}

// ============================================
// 平台配置
// ============================================

export interface PlatformConfig {
  id: string;
  platformCode: string;
  /** 站点/市场标识（Amazon marketplaceId 等），空串表示默认站点 */
  marketplaceId?: string;
  enabled: boolean;
  syncIntervalMin: number;
  credentials: Record<string, string>;
  settings?: Record<string, any>;
}

// ============================================
// 同步结果
// ============================================

export interface SyncResult {
  platformCode: string;
  status: 'success' | 'failed' | 'partial';
  ordersFound: number;
  ordersSynced: number;
  ordersFailed: number;
  errors?: string[];
  durationMs: number;
}

// ============================================
// 平台状态
// ============================================

export interface PlatformStatus {
  code: string;
  name: string;
  enabled: boolean;
  configured: boolean;
  lastSyncAt?: Date;
  lastSyncStatus?: string;
  nextSyncAt?: Date;
}

// ============================================
// 平台注册表
// ============================================

export interface PlatformRegistry {
  register(adapter: PlatformAdapter): void;
  get(platformCode: string): PlatformAdapter | undefined;
  getAll(): PlatformAdapter[];
  getAvailablePlatforms(): string[];
}
