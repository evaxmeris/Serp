import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { decrypt } from '../crypto-utils';

const endpoints = {
  na: 'https://sellingpartnerapi-na.amazon.com',
  eu: 'https://sellingpartnerapi-eu.amazon.com',
  fe: 'https://sellingpartnerapi-fe.amazon.com',
};
const reportsPath = '/reports/2021-06-30';
const defaultPollTimeout = 10 * 60_000;

type Credentials = {
  lwaClientId: string;
  lwaClientSecret: string;
  lwaRefreshToken: string;
  region: keyof typeof endpoints;
};

// 嵌套解密：jsonb 字段可能每个值单独加密（hex / base64:），也可能是已解密明文（如 region='na'）。
// decrypt() 会尝试 AES-256-GCM 解密，失败时原样返回——所以直接对每个字符串字段调用 decrypt() 是安全的。
function tryDecrypt(v: unknown): string {
  if (typeof v !== 'string') return '';
  if (!v) return '';
  try {
    return decrypt(v).trim();
  } catch {
    return v;
  }
}

export function resolveReportCredentials(stored: unknown): Credentials & { marketplaceId?: string } {
  // stored 是 jsonb（已是 object）或整串加密字符串
  let raw: Record<string, unknown>;
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    raw = stored as Record<string, unknown>;
  } else if (typeof stored === 'string') {
    try {
      raw = JSON.parse(decrypt(stored)) as Record<string, unknown>;
    } catch {
      throw new Error('Amazon 凭证既不是对象也不是可解密的 JSON 字符串');
    }
  } else {
    throw new Error('Amazon 凭证字段为空');
  }
  const lwaClientId = tryDecrypt(raw.lwaClientId);
  const lwaClientSecret = tryDecrypt(raw.lwaClientSecret);
  const lwaRefreshToken = tryDecrypt(raw.lwaRefreshToken);
  const marketplaceId = tryDecrypt(raw.marketplaceId);
  const regionRaw = tryDecrypt(raw.region) || 'na';
  if (!lwaClientId || !lwaClientSecret || !lwaRefreshToken) {
    throw new Error('Amazon 凭证缺少 LWA 字段或解密失败');
  }
  const regionKey = regionRaw.toLowerCase();
  if (regionKey !== 'na' && regionKey !== 'eu' && regionKey !== 'fe') {
    throw new Error(`Amazon SP-API 区域必须为 na/eu/fe，当前为 "${regionRaw}"`);
  }
  return {
    lwaClientId, lwaClientSecret, lwaRefreshToken, region: regionKey,
    marketplaceId: marketplaceId || undefined,
  };
}

type ReportParams = {
  marketplaceIds: string[];
  dataStartTime?: string;
  dataEndTime?: string;
  reportOptions?: Record<string, string>;
};

// The adapter's authenticated request methods are private and currently accept no POST body.
const tokens = new WeakMap<Credentials, { token: string; expiresAt: number }>();

async function fetchResponse(url: string, label: string, options?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, options);
  } catch {
    throw new Error(`${label}失败：网络连接异常或请求超时`);
  }
}

async function getToken(creds: Credentials, signal: AbortSignal): Promise<string> {
  const cached = tokens.get(creds);
  if (cached && cached.expiresAt > Date.now() + 300_000) return cached.token;

  const response = await fetchResponse('https://api.amazon.com/auth/o2/token', 'LWA 换取令牌', {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: creds.lwaRefreshToken,
      client_id: creds.lwaClientId,
      client_secret: creds.lwaClientSecret,
    }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (!response.ok) throw new Error(`LWA 换取令牌失败 HTTP ${response.status}`);
  const { access_token, expires_in } = await response.json() as {
    access_token?: string;
    expires_in?: number;
  };
  if (!access_token) throw new Error('LWA 响应缺少访问令牌');
  tokens.set(creds, { token: access_token, expiresAt: Date.now() + (expires_in ?? 3600) * 1000 });
  return access_token;
}

async function reportRequest<T>(
  creds: Credentials, path: string, params?: ReportParams & { reportType: string },
  signal = AbortSignal.timeout(10 * 60_000),
): Promise<T> {
  const method = params ? 'POST' : 'GET';
  const label = `SP-API ${method} ${path}`;
  for (let retry = 0; ; retry++) {
    const response = await fetchResponse(endpoints[creds.region] + reportsPath + path, label, {
      method,
      headers: { 'x-amz-access-token': await getToken(creds, signal), 'Content-Type': 'application/json' },
      body: params ? JSON.stringify(params) : undefined,
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (response.ok) return await response.json() as T;
    if (response.status !== 429 || retry >= 4) {
      throw new Error(`${label} 失败 HTTP ${response.status}（请求 ID ${response.headers.get('x-amzn-requestid') ?? '未知'}）`);
    }
    const retryAfter = response.headers.get('retry-after');
    const seconds = retryAfter === null ? NaN : Number(retryAfter);
    const retryMs = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter ?? '') - Date.now();
    await delay(Math.max((params ? 60_000 : 2000) * 2 ** retry, retryMs || 0), undefined, { signal });
  }
}

export async function createReport(creds: Credentials, reportType: string, params: ReportParams) {
  const { reportId } = await reportRequest<{ reportId?: string }>(creds, '/reports', { ...params, reportType });
  if (!reportId) throw new Error('创建报告响应缺少 reportId');
  return reportId;
}

export async function pollReport(reportId: string, creds: Credentials, timeoutMs = defaultPollTimeout) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    while (!signal.aborted) {
      const { processingStatus, reportDocumentId } = await reportRequest<{
        processingStatus: string;
        reportDocumentId?: string;
      }>(creds, `/reports/${encodeURIComponent(reportId)}`, undefined, signal);

      switch (processingStatus) {
        case 'DONE':
          if (!reportDocumentId) throw new Error('报告已生成，但响应缺少 reportDocumentId');
          return reportDocumentId;
        case 'IN_QUEUE':
        case 'IN_PROGRESS':
          await delay(15_000, undefined, { signal });
          break;
        default:
          throw new Error(`报告 ${reportId} 处理结束，Amazon 状态：${processingStatus}`);
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  throw new Error(`报告 ${reportId} 轮询超时（${timeoutMs} 毫秒）`);
}

export async function downloadReportDocument(reportDocumentId: string, creds: Credentials) {
  const { url, compressedResultUrl, compressionAlgorithm } = await reportRequest<{
    url?: string;
    compressedResultUrl?: string;
    compressionAlgorithm?: string;
  }>(creds, `/documents/${encodeURIComponent(reportDocumentId)}`);
  const downloadUrl = url ?? compressedResultUrl;
  if (!downloadUrl) throw new Error('报告文档响应缺少下载地址');
  if (compressionAlgorithm && compressionAlgorithm !== 'GZIP') throw new Error('报告文档压缩格式不受支持');

  const response = await fetchResponse(downloadUrl, '下载报告文档', { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`下载报告文档失败 HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  // Fetch may already have decompressed an HTTP Content-Encoding: gzip response.
  return (bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes).toString('utf8');
}

export async function runReportPipeline<Row>(
  creds: Credentials, reportType: string, params: ReportParams, csvParser: (text: string) => Row[],
): Promise<Row[]> {
  const reportId = await createReport(creds, reportType, params);
  const documentId = await pollReport(reportId, creds);
  return csvParser(await downloadReportDocument(documentId, creds));
}
