import type { weeklyOrders } from '@/lib/workbench-weekly';

export type WeeklySnapshot = Awaited<ReturnType<typeof weeklyOrders>>;

export default function WeeklyOrders({ report }: { report: WeeklySnapshot }) {
  const rows = [['sales', 'B2B 销售单'], ['retail', '平台零售单']] as const;
  return (
    <section aria-label="运营周报" className="rounded-xl border bg-card p-5 text-card-foreground">
      <h2 className="font-semibold">运营周报 · 订单量</h2>
      <p className="mt-1 text-xs text-muted-foreground">{report.from} 至 {report.through} · 北京时间</p>
      <table className="my-3 w-full text-right text-sm tabular-nums">
        <thead className="text-muted-foreground">
          <tr><th className="text-left">订单类型</th><th>上周</th><th>前一周</th><th>增减</th></tr>
        </thead>
        <tbody>
          {rows.map(([key, label]) => {
            const last = report.last[key];
            const prev = report.previous[key];
            const delta = last == null || prev == null ? null : last - prev;
            return (
              <tr className="border-t" key={key}>
                <th className="py-3 text-left font-medium" scope="row">{label}</th>
                <td>{last ?? '未获取'}</td><td>{prev ?? '未获取'}</td>
                <td>{delta === null ? '—' : delta > 0 ? '+' + delta : delta}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="text-xs text-muted-foreground">按自然周统计，含取消单。B2B 按创建时间，零售按平台下单时间。缺失数据不计算增减。</p>
    </section>
  );
}
