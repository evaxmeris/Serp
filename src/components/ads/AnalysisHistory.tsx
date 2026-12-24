'use client'

import {useState} from 'react'
import {useAdsAccounts, useAdsRecommendations} from '@/hooks/use-ads'
import {fmtInt, fmtMoney, fmtPct} from './shared'

// 同一报告可能重跑多次。按版本展示，避免重复累计花费和销售额。
export function AnalysisHistory({accountId,selected,disabled,onOpen}:{
  accountId:string; selected?:string|null; disabled?:boolean
  onOpen?:(id:string,degraded:boolean)=>void
}){
  const [page,setPage]=useState(1)
  const accounts=useAdsAccounts({active:true})
  const account=accounts.data?.items.find(a=>a.id===accountId)
  const currency=account?.marketplace?.currency
  const money=(value?:number|null)=>currency ? fmtMoney(value,currency) : '—'
  const query=useAdsRecommendations({accountId,accountVersion:account?.accountVersion,page,limit:onOpen?5:15})
  const total=query.data?.pagination.totalPages??0
  const button='rounded-md border px-3 py-1.5 text-sm disabled:opacity-50 hover:bg-muted'
  return <section className="min-w-0 space-y-3 rounded-xl border bg-card p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="font-semibold">历史分析{currency?' · '+currency:''}</h2>
      <button className={button} disabled={query.isFetching} onClick={async()=>{
        const fresh=await accounts.refetch()
        const current=fresh.data?.items.find(a=>a.id===accountId)
        if(fresh.isSuccess&&current&&current.accountVersion===account?.accountVersion)await query.refetch()
      }}>刷新记录</button>
    </div>
    <p className="text-sm text-muted-foreground">按分析时间倒序。每行是一次报告分析，同一期间可能重复。受限分析缺少投放报告，不能核对出价。</p>
    {accounts.isError||query.isError?<p role="alert">读取失败，请检查账户权限后刷新。</p>
      :!account&&!accounts.isLoading?<p>当前账户不可用，请重新选择。</p>
      :!account||query.isFetching?<p role="status">正在读取分析记录…</p>
      :!query.data?.items.length?<p className="py-5 text-center text-muted-foreground">暂无分析记录，请在投流优化中心上传报告并分析。</p>
      :<div className="overflow-x-auto"><table className="w-full whitespace-nowrap text-right text-sm tabular-nums">
        <thead className="bg-muted text-muted-foreground"><tr>
          {onOpen&&<th className="p-3 text-left">复核</th>}
          <th className="p-3 text-left">报告期间 / 分析时间</th>
          {['花费','广告销售额','订单','ACoS','报告'].map(t=><th className="p-3" key={t}>{t}</th>)}
        </tr></thead>
        <tbody>{query.data.items.map(r=><tr key={r.id} className={selected===r.id?'bg-primary/5':'border-b'}>
          {onOpen&&<td className="p-3 text-left"><button className={button} disabled={disabled||selected===r.id}
            onClick={()=>onOpen(r.id,r.degraded===true)}>{selected===r.id?'当前版本':'继续复核'}</button></td>}
          <td className="p-3 text-left">{r.report?.startDate?.slice(0,10)??'未知'} 至 {r.report?.endDate?.slice(0,10)??'未知'}
            <div className="text-xs text-muted-foreground">{new Date(r.createdAt).toLocaleString()} · {r.degraded?'受限分析':'常规分析'}</div></td>
          <td className="p-3">{money(r.metrics?.spend)}</td><td className="p-3">{money(r.metrics?.sales)}</td>
          <td className="p-3">{fmtInt(r.metrics?.orders)}</td><td className="p-3">{fmtPct(r.metrics?.acos)}</td>
          <td className="max-w-52 truncate p-3" title={r.report?.fileName}>{r.report?.fileName}</td>
        </tr>)}</tbody>
      </table></div>}
    {(page>1||total>1)&&<div className="flex items-center justify-end gap-3 text-sm">
      <button className={button} disabled={page===1||query.isFetching} onClick={()=>setPage(page-1)}>上一页</button>
      第 {page} 页
      <button className={button} disabled={page>=total||query.isFetching} onClick={()=>setPage(page+1)}>下一页</button>
    </div>}
  </section>
}
