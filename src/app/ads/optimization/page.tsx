'use client';

/**
 * 投流优化中心（M1 主页面）— FE 设计 §1/§2 布局
 * 上传卡 → 账户总览 → 族级 Tabs → 四区 Tabs → 执行摘要 + 批量表按钮
 * 组件内部自取数据（useAdsReportResult/useAdsKeywords），页面只编排 + 传 recommendationId
 */
import { useAdsAccounts } from '@/hooks/use-ads';
import { useIsMutating } from '@tanstack/react-query';
import { AnalysisHistory } from '@/components/ads/AnalysisHistory';
import { Fragment, useState, useRef } from 'react';
import { LiveCampaigns, type OpenLiveGroup } from '@/components/ads/LiveCampaigns';
import { BidRehearsal } from '@/components/ads/BidRehearsal';

import { ReportUploadCard } from '@/components/ads/ReportUploadCard';
import { AccountSummaryCards } from '@/components/ads/AccountSummaryCards';
import { FamilyOverviewTable } from '@/components/ads/FamilyOverviewTable';
import { CloseMatrixTable } from '@/components/ads/CloseMatrixTable';
import { NegateListTable } from '@/components/ads/NegateListTable';
import { ExpandTable } from '@/components/ads/ExpandTable';
import { ExpandKeywordsTable } from '@/components/ads/ExpandKeywordsTable';
import { LayerCheckPanel } from '@/components/ads/LayerCheckPanel';
import { ExecutionSummaryBar } from '@/components/ads/ExecutionSummaryBar';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';


function SelectionPreview({accountId,accountVersion,recommendationId}:{accountId:string;accountVersion?:string;recommendationId:string}) {
  const [message,setMessage]=useState('')
  const [issues,setIssues]=useState<{line:number;reason:string}[]>([])
  const [busy,setBusy]=useState(false)
  async function preview(){
    setIssues([])
    setBusy(true)
    setMessage('')
    try {
      const response=await fetch('/api/v1/ads/api',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({accountId,accountVersion,recommendationId,confirm:false})})
      const {data,message}=await response.json()
      if(!response.ok || data?.executable!==false) setMessage(message || '预检失败')
      else {
        setIssues(data.issues ?? [])
        setMessage(`本次快照共 ${data.total} 行，提价 ${data.raise}，降价 ${data.lower}，重复目标 ${data.duplicate}，数据或方向异常 ${data.invalid}，其他操作 ${data.other}。更改勾选后请重新预检。`)
      }
    } catch { setMessage('预检失败，请重新检查连接。') }
    finally { setBusy(false) }
  }
  return <section className="rounded-lg border p-4 text-sm">
    <button type="button" disabled={busy || !accountId} onClick={preview}
      className="rounded-md bg-primary px-4 py-2 text-primary-foreground disabled:opacity-50">
      {busy?'正在预检…':'预检已勾选的调价'}
    </button>
    <p className="mt-2">仅检查美站目标、出价和方向，未核算预算与利润。不会提交到亚马逊。</p>
    <p role="status">{message}</p>
    {issues.length>0 && <div className="mt-3 max-h-64 overflow-auto">
      <table className="w-full text-left">
        <caption className="text-left">勾选清单异常（按导出顺序，最多显示 20 行）</caption>
        <thead><tr><th scope="col">清单行号</th><th scope="col">需复核原因</th></tr></thead>
        <tbody>{issues.map(issue=><tr key={issue.line} className="border-t">
          <th scope="row" className="py-1">{issue.line}</th><td>{issue.reason}</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </section>
}

export default function AdsOptimizationPage() {
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');
  const accounts = useAdsAccounts({active:true});
  const selected = accounts.isError ? undefined : accounts.data?.items.find(a=>a.id===selectedAccountId);
  const accountKey=JSON.stringify([selectedAccountId,selected?.accountVersion,!!selected,selected?.access])
  return <AccountWorkspace key={accountKey} accounts={accounts} selectedAccountId={selectedAccountId}
    setSelectedAccountId={setSelectedAccountId} accountKey={accountKey}/>
}

// 重新绑定时同时卸载历史详情、勾选和导出预览，旧回调仅能更新已卸载的工作区。
function AccountWorkspace({accounts,selectedAccountId,setSelectedAccountId,accountKey}:{
  accounts:ReturnType<typeof useAdsAccounts>;selectedAccountId:string;setSelectedAccountId:(id:string)=>void;accountKey:string
}) {
  const saving = useIsMutating({mutationKey:['ads-keyword-edit']})>0;
  const selected = accounts.isError ? undefined : accounts.data?.items.find(a=>a.id===selectedAccountId);
  const [hasBaseline,setHasBaseline]=useState(false)
  const lookup=useRef<OpenLiveGroup>(null)
  const [activeRecommendationId, setActiveRecommendationId] = useState<string | null>(null);
  const [degraded, setDegraded] = useState(false);



  const handleAnalyzed = (recId: string, isDegraded?: boolean) => {
    setActiveRecommendationId(recId);
    setDegraded(!!isDegraded);
  };

  const handleAccountChange = (id: string) => {
    setSelectedAccountId(id);
    setActiveRecommendationId(null); // 切换账户 → 清空当前决策（FE 设计 §2 切换行为）
    setDegraded(false);
  };

  return (
    <div className="space-y-6 fade-in">
      <div>
        <h1 className="text-2xl font-semibold">投流优化中心</h1>
        <p className="text-sm text-muted-foreground">
          {selected?.access?.live===false?'当前可复核已导入的搜索词报告。':'美国站可直接读取搜索词报告，筛选并导出复核清单。'}调价和否定由运营在亚马逊后台执行。
        </p>
      </div>


      {/* 1. 上传/分析驱动区 */}
      <ReportUploadCard hasBaseline={hasBaseline} key={accountKey} openLiveGroup={(ref,kind,review)=>lookup.current?.(ref,kind,review)??'请先核对美国站实时读取权限。'} accounts={accounts}
        accountId={selectedAccountId}
        onAccountChange={handleAccountChange}
        onAnalyzed={handleAnalyzed}
      />

      {selected && <AnalysisHistory key={'history-'+selectedAccountId} accountId={selectedAccountId}
        selected={activeRecommendationId} disabled={saving} onOpen={handleAnalyzed} />}
      {selected?.marketplace?.code==='US'&&selected.access?.live!==false&&<LiveCampaigns accountName={selected.name} onBaseline={setHasBaseline} accountVersion={selected.accountVersion} lookup={lookup} key={'campaigns-'+accountKey} accountId={selectedAccountId} />}
      <details><summary className="cursor-pointer">模拟练习 · 不使用真实投放数据</summary><BidRehearsal/></details>
      {!selected || activeRecommendationId == null ? null : (
        <Fragment key={activeRecommendationId}>
          {/* 2. 账户总览 */}
          <AccountSummaryCards recommendationId={activeRecommendationId} accountId={selectedAccountId} />

          {/* 3. 族级总览 */}
          <FamilyOverviewTable recommendationId={activeRecommendationId} />

          {/* 4. 四区 Tabs */}
          <Tabs defaultValue="closeMatrix">
            <TabsList className="h-auto max-w-full flex-wrap">
              <TabsTrigger value="closeMatrix">关闭矩阵</TabsTrigger>
              <TabsTrigger value="negate">否定清单</TabsTrigger>
              <TabsTrigger value="expand">拓词</TabsTrigger>
              <TabsTrigger value="layer">层级核对</TabsTrigger>
            </TabsList>
            <TabsContent value="closeMatrix">
              <CloseMatrixTable recommendationId={activeRecommendationId} degraded={degraded} />
            </TabsContent>
            <TabsContent value="negate">
              <NegateListTable recommendationId={activeRecommendationId} />
            </TabsContent>
            <TabsContent value="expand">
              <ExpandTable recommendationId={activeRecommendationId} />
              <ExpandKeywordsTable key={activeRecommendationId} recommendationId={activeRecommendationId} />
            </TabsContent>
            <TabsContent value="layer">
              <LayerCheckPanel recommendationId={activeRecommendationId} degraded={degraded} />
            </TabsContent>
          </Tabs>

          {/* 5. 执行摘要 + 批量表 */}
          {selected.access?.upload===false ? <p role="status">调价预检和批量表导出需要广告编辑权限。</p> : <>{saving ? <p role="status">正在保存勾选和改价，保存完成后请重新预检。</p> :
            <SelectionPreview accountVersion={selected.accountVersion} key={selectedAccountId+":"+activeRecommendationId} accountId={selectedAccountId} recommendationId={activeRecommendationId} />}
          <ExecutionSummaryBar accountVersion={selected.accountVersion} key={JSON.stringify([selectedAccountId,activeRecommendationId])} accountId={selectedAccountId} recommendationId={activeRecommendationId} degraded={degraded} />
          </>}
        </Fragment>
      )}
    </div>
  );
}
