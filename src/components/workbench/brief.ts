type Snapshot = {
  role: string;
  generatedAt: string;
  summary: Record<string, unknown>;
  alerts?: Record<string, number>;
};

const metrics = [
  ['todaySalesOrders', '今日 B2B 销售单', '单'],
  ['todayPlatformOrders', '今日平台零售单', '单'],
  ['overdueReceivableCount', '逾期未结订单', '单'],
] as const;

export function reconcileWarning(summary?: Record<string, unknown>) {
  const failed = summary?.reconcileFailedChecks;
  return typeof failed === 'number' && failed > 0
    ? String(failed) + ' 个仓库与平台组合对账失败，告警数仅含已完成的统计。请重试。'
    : '';
}

export function operatingBrief(data?: Snapshot | null) {
  if (!data || !['owner', 'admin'].includes(data.role)) return null;
  const items = metrics.map(([key, label, unit]) => {
    const n = data.summary?.[key];
    const count = typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
    return { key, label, value: count === null ? '未提供' : count.toLocaleString('zh-CN') + ' ' + unit,
      attention: key === 'overdueReceivableCount' && !!count };
  });
  const date = new Date(data.generatedAt);
  const stamp = Number.isNaN(date.getTime()) ? '时间未提供' :
    date.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) + ' 北京时间';
  const lines = items.map(item => item.label + ' ' + item.value);
  const next = items.some(item => item.attention) ? '请财务核对逾期订单的到账记录和跟进安排。' : '';
  const alertLabels = [
    ['reconcileAlerts', '对账差异超阈值'],
    ['platformSyncFailures24h', '近 24 小时同步失败'],
    ['pendingReplenishmentSuggestions', '补货建议待处理'],
  ];
  const alertLines = alertLabels.map(([key, label]) => {
    const n = data.alerts?.[key];
    return label + ' ' + (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : '未提供');
  });
  const decisions: string[] = [];
  if (reconcileWarning(data.summary)) decisions.push('先补齐缺失的对账结果，再判断库存差异。');
  if (data.alerts?.platformSyncFailures24h && data.alerts.platformSyncFailures24h > 0)
    decisions.push('请运营确认同步是否恢复，再使用平台数据。');
  if (next) decisions.push(next);
  if (data.alerts?.reconcileAlerts && data.alerts.reconcileAlerts > 0)
    decisions.push('请仓库核对差异明细，确认哪些需要提交调整单。');
  if (data.alerts?.pendingReplenishmentSuggestions && data.alerts.pendingReplenishmentSuggestions > 0)
    decisions.push('请采购结合在途数量复核补货建议，确认是否需要下单。');
  const text = ['经营简报 · ' + stamp, ...lines, reconcileWarning(data.summary), ...alertLines, ...decisions]
    .filter(Boolean).join('\n');
  return { items, stamp, next, text, decisions };
}
