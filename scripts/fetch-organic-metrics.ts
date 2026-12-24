#!/usr/bin/env -S npx tsx
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { resolveReportCredentials, runReportPipeline } from '../src/lib/spapi/report-fetcher';

const prisma = new PrismaClient();
const dayMs = 86_400_000;
const reportType = 'GET_SALES_AND_TRAFFIC_REPORT';

interface SalesAndTrafficReport {
  salesAndTrafficByAsin: Array<{
    childAsin: string;
    salesByAsin: {
      unitsOrdered?: number;
      orderedProductSales?: { amount: number };
    };
    trafficByAsin: {
      sessions?: number;
      pageViews?: number;
      unitSessionPercentage?: number;
      buyBoxPercentage?: number;
    };
  }>;
}

function parseSalesAndTraffic(text: string) {
  const report = JSON.parse(text.replace(/^\uFEFF/, '')) as SalesAndTrafficReport;
  if (!Array.isArray(report.salesAndTrafficByAsin)) {
    throw new Error('销售与流量报告缺少 salesAndTrafficByAsin 数组');
  }
  return report.salesAndTrafficByAsin.map(({ childAsin, salesByAsin, trafficByAsin }) => {
    if (!childAsin || !salesByAsin || !trafficByAsin) {
      throw new Error('销售与流量报告的 ASIN 行缺少必要字段');
    }
    return {
      asin: childAsin,
      sessions: trafficByAsin.sessions ?? null,
      pageViews: trafficByAsin.pageViews ?? null,
      unitsOrdered: salesByAsin.unitsOrdered ?? null,
      orderedProductSales: salesByAsin.orderedProductSales?.amount ?? null,
      unitSessionPercentage: trafficByAsin.unitSessionPercentage ?? null,
      buyBoxPercentage: trafficByAsin.buyBoxPercentage ?? null,
      source: 'SP_API_OFFICIAL',
    };
  });
}

async function main() {
  const config = await prisma.platformSyncConfig.findFirst({
    where: { platformCode: 'amazon', enabled: true },
    orderBy: { marketplaceId: 'asc' },
    select: { credentials: true, marketplaceId: true },
  });
  if (!config) throw new Error('platform_sync_configs 中没有启用的 Amazon 配置');
  const creds = resolveReportCredentials(config.credentials);
  const marketplaceId = config.marketplaceId || creds.marketplaceId || 'ATVPDKIKX0DER';
  const now = Date.now();
  const today = Math.floor(now / dayMs) * dayMs;
  const asins = new Set<string>();
  let written = 0;
  const failedDays: string[] = [];

  // salesAndTrafficByAsin aggregates the entire requested window. Request one day per report.
  for (let day = today - 7 * dayMs; day <= today; day += dayMs) {
    const date = new Date(day);
    const dataStartTime = date.toISOString();
    const dataEndTime = new Date(Math.min(day + dayMs - 1, now)).toISOString();
    const dayLabel = dataStartTime.slice(0, 10);
    console.log(`[${dayLabel}] 拉取 Amazon 销售与流量报告（${marketplaceId}）`);
    try {
      const rows = await runReportPipeline(creds, reportType, {
        marketplaceIds: [marketplaceId],
        dataStartTime,
        dataEndTime,
        reportOptions: { dateGranularity: 'DAY', asinGranularity: 'CHILD' },
      }, parseSalesAndTraffic);

      await prisma.$transaction(async tx => {
        for (const { asin, ...metrics } of rows) {
          const key = { asin, marketplaceId, date };
          await tx.adOrganicMetric.upsert({
            where: { asin_marketplaceId_date: key },
            create: { ...key, ...metrics },
            update: metrics,
          });
        }
      }, { timeout: 60_000 });
      for (const { asin } of rows) asins.add(asin);
      written += rows.length;
      console.log(`[${dayLabel}] 入库 ${rows.length} 行`);
    } catch (error) {
      failedDays.push(dayLabel);
      console.error(`[${dayLabel}] 拉取或入库失败：`, error instanceof Error ? error.message : '未知错误');
    }
  }

  console.log(`真实拉到 ${asins.size} 个 ASIN，入库 ${written} 行`);
  if (failedDays.length) throw new Error(`部分日期处理失败：${failedDays.join('、')}`);
  if (written === 0) throw new Error('报告未返回可以入库的 ASIN 行');
}

main().catch(error => {
  console.error('自然流量数据拉取失败：', error instanceof Error ? error.message : '未知错误');
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
