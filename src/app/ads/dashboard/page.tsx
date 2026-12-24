'use client'

import {mirrorTiming} from '@/lib/ads/report-timing'
import {ReportScheduleStatus} from '@/components/ads/ReportScheduleStatus'
import {ViewerArchive,OnlineTerms,useOwnerFreshness} from '@/components/ads/OnlineTerms'
import {TermExplorer} from '@/components/ads/TermExplorer'
import Link from 'next/link'
import {ManualArchive} from '@/components/ads/ManualArchive'
import {useState,useRef} from 'react'
import {useAdsAccounts} from '@/hooks/use-ads'
import {AnalysisHistory} from '@/components/ads/AnalysisHistory'

// 看板只显示选中账户的报告快照，与实时投放配置分开。
export default function AdsDashboardPage(){
  const accounts=useAdsAccounts({active:true})
  const draft=useRef('')
  const openReport=useRef<((id:string)=>void)|null>(null)
  const [id,setId]=useState('')
  const items=accounts.isError?[]:accounts.data?.items??[]
  const account=items.find(a=>a.id===id)??(!id&&items.length===1?items[0]:undefined)
  return <div className="space-y-5">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-2xl font-semibold">广告数据看板</h1>
        <p className="text-sm text-muted-foreground">查看报告期间的广告表现。平台报告和手动导入分开展示，非实时花费。</p></div>
      <Link className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground" href="/ads/optimization">进入投流优化中心</Link>
    </header>
    {accounts.isError?<button onClick={()=>accounts.refetch()}>账户读取失败，点击重试</button>
      :accounts.isLoading?<p>正在读取账户…</p>
      :!items.length?<p>暂无可用广告账户，请联系广告管理员。</p>
      :<label className="flex flex-wrap items-center gap-3 text-sm">广告账户
        <select className="max-w-full rounded-md border bg-background p-2" value={account?.id??''} onChange={e=>{
          if(draft.current&&draft.current===account?.id&&!window.confirm('当前账户有复核草稿，切换后会清空。已导出或确定放弃？'))return
          draft.current=''
          setId(e.target.value)
        }}>
          <option value="" disabled>请选择广告账户</option>
          {items.map(a=><option key={a.id} value={a.id}>{a.name} · {a.marketplace?.name}</option>)}
        </select>
      </label>}
    {process.env.NODE_ENV==='development'&&account?.marketplace?.code==='US'&&account.access?.live&&account.accountVersion&&
      <ManualArchive openReport={id=>openReport.current?.(id)} key={JSON.stringify([account.id,account.accountVersion,account.access])} accountId={account.id} version={account.accountVersion}/>}
    {account?.marketplace?.code==='US'&&<AccountReports accountVersion={account.accountVersion} key={JSON.stringify(['reports',account.id,account.accountVersion,account.access])} accountId={account.id} accountName={account.name} access={account.access} onDraftChange={dirty=>{draft.current=dirty?account.id:''}}/>}
    {account?.marketplace?.code==='US'&&<TermExplorer openReport={openReport} accountVersion={account.accountVersion} key={JSON.stringify(['terms',account.id,account.accountVersion,account.access])} accountId={account.id}/>}
    {account&&<AnalysisHistory key={JSON.stringify(['history',account.id,account.accountVersion,account.access])} accountId={account.id}/>}
  </div>
}


function AccountReports({accountId,accountVersion,accountName,onDraftChange,access}:{accountVersion?:string;access?:{live:boolean;receipts:boolean};accountId:string;accountName:string;onDraftChange:(dirty:boolean)=>void}){
  const coverage=useOwnerFreshness(accountId,true,accountVersion)
  const data=coverage.data
  const stockTiming=mirrorTiming(data?.stockSyncedAt,data?.orderWindow)
  const orderTiming=mirrorTiming(data?.orderUpdatedAt,data?.orderWindow)
  const label=(time:string|null)=>time?new Date(time).toLocaleString('zh-CN'):'暂无可核实记录'
  return <>
  {data&&<section aria-label="店铺镜像时间" className="flex flex-wrap gap-3 rounded-lg border p-3 text-sm">
    {data.orderUpdatedAt!==undefined&&<span>订单最近更新 · {label(data.orderUpdatedAt)}</span>}
    {data.orderWindow&&<span>美国站最新默认报表期间（美西 {data.orderWindow.startDate} 至 {data.orderWindow.endDate}）· 店铺已发货 {data.orderWindow.shipped} 单，仅统计本地已同步记录，按下单日统计，含自然订单，不能视为广告归因订单。</span>}
    {data.stockSyncedAt!==undefined&&<span>FBA 最近快照 · {label(data.stockSyncedAt)}</span>}
    {orderTiming==='before'&&<span className="text-amber-700">订单最近更新时间早于默认报表期，请先核对同步，勿按零销量判断投放。</span>}
    {orderTiming==='missing'&&<span className="text-amber-700">缺少订单更新记录，无法核实期间销量。</span>}
    {stockTiming&&<span className="w-full text-amber-700">{{
      before:'FBA 快照早于默认报表期，请先更新库存再评估加投。',
      after:'FBA 快照晚于默认报表期，不能据此推断期间是否缺货。',
      during:'FBA 快照只反映默认报表期内一个时点，请复核当前可售量。',
      missing:'缺少可核实的 FBA 快照，请先核对可售量。'
    }[stockTiming]}</span>}
    <span className="text-muted-foreground">仅显示已核实归属的最新记录，不能据此判断同步是否完整。</span>
  </section>}
  {access?.live!==false&&<ReportScheduleStatus accountVersion={accountVersion} accountId={accountId}/>}
  {access?.live===false?<ViewerArchive account={accountId} version={accountVersion} name={accountName}/>:
  <OnlineTerms accountVersion={accountVersion} canReadReceipts={access?.receipts} onDraftChange={onDraftChange} accountName={accountName} accountId={accountId} hostCoverage={coverage}/>}
  </>
}
