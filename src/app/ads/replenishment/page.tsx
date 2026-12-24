import Link from 'next/link'

// 沿用库存页的测算口径，尚未接入已确认的在途批次。
export default function AdsReplenishmentPage(){
  return <section className="space-y-4">
    <h1 className="text-2xl font-semibold">补货计划</h1>
    <p>先核对可售库存、日均销量和到货周期，再核减已确认到货量。当前仅支持缺口测算。</p>
    <Link className="inline-block rounded-md bg-primary px-4 py-2 text-primary-foreground" href="/ads/inventory">测算库存覆盖与缺口</Link>
  </section>
}
