import { operatingBrief, reconcileWarning } from '../src/components/workbench/brief';

test('partial reconciliation is disclosed even with zero confirmed alerts', () => {
  const summary = { reconcileFailedChecks: 1 };
  expect(reconcileWarning(summary)).toContain('对账失败');
  expect(reconcileWarning({ reconcileFailedChecks: 0 })).toBe('');
  const brief = operatingBrief({ role: 'owner', generatedAt: '', summary,
    alerts: { reconcileAlerts: 0, platformSyncFailures24h: 4, total: 999 } })!;
  expect(brief.text).toContain('仅含已完成');
  expect(brief.text).toContain('同步失败 4');
  expect(brief.text).toContain('补货建议待处理 未提供');
  expect(brief.text).not.toContain('999');
});

const sample = { role: 'owner', generatedAt: '2026-12-14T17:00:00Z',
  summary: { todaySalesOrders: 3, todayPlatformOrders: 17, overdueReceivableCount: 2 } };

test('B2B and retail remain separate and overdue orders trigger follow-up', () => {
  const brief = operatingBrief(sample)!;
  expect(brief.items.map(item => item.value)).toEqual(['3 单', '17 单', '2 单']);
  expect(brief.text).toContain('财务');
  expect(brief.stamp).toContain('15');
});
test('missing counts are never displayed as zero', () => {
  const brief = operatingBrief({ ...sample, role: 'admin',
    summary: { todaySalesOrders: 0, todayPlatformOrders: -1 } })!;
  expect(brief.items.map(item => item.value)).toEqual(['0 单', '未提供', '未提供']);
  expect(brief.next).toBe('');
});
test('other roles cannot render the owner brief', () => {
  for (const role of ['finance', 'ops', 'sales', 'warehouse', 'viewer', 'purchasing', '']) {
    expect(operatingBrief({ ...sample, role })).toBeNull();
  }
  expect(operatingBrief(null)).toBeNull();
});
