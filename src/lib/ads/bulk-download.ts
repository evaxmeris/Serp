import type { AdBulkTableStats } from '@/types/ads';

export async function readBulkResponse(response: Response) {
  const type = response.headers.get('content-type')?.split(';')[0].trim();
  if (!response.ok || type !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    throw new Error('未收到 Excel 文件，请重新登录或重试');
  const stats: AdBulkTableStats = JSON.parse(response.headers.get('X-Ads-Stats') || 'null');
  if (!stats || [stats.close, stats.bidChange, stats.negate, stats.create]
    .some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error('批量表缺少有效统计');
  const file = await response.blob();
  const magic = new Uint8Array(await file.slice(0,4).arrayBuffer());
  if (magic.join(',') !== '80,75,3,4') throw new Error('批量表文件格式异常');
  return {file, stats};
}

export function downloadBulk(file: Blob, recommendationId: string) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(file);
  try {
    link.href = url;
    link.download = `ads-bulk-${recommendationId.slice(0,8)}.xlsx`;
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}
