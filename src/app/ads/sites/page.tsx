'use client';

/**
 * 站点管理（M1）— 广告账户绑定 + marketplace 配置
 * 权限：ads:view 查看 / ads:admin 增删改
 */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import {
  useAdsAccounts,
  useAdsMarketplaces,
  useCreateAdAccount,
  useUpdateAdAccount,
  useDeleteAdAccount,
  useCreateMarketplace,
  useUpdateMarketplace,
  useDeleteMarketplace,
} from '@/hooks/use-ads';
import { useAdsPerms, fmtDate } from '@/components/ads/shared';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useToast, ToastContainer } from '@/components/ui/toast';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { Badge } from '@/components/ui/badge';

export default function AdsSitesPage() {
  const { hasPerm } = useAdsPerms();
  const { toast, toasts, removeToast } = useToast();
  const [binding,setBinding]=useState(false)
  async function bindOwner(id:string,version:string,register=false){
    if(binding||!confirm(register?'仅登记美国站广告账户范围？本操作会写入权限目录及审计，不分配角色或更改投放。':'核对美国站广告与财务卖家，绑定唯一店铺并加密站点配置？不会修改历史订单或投放。'))return
    setBinding(true)
    try{
      const response=await fetch('/api/v1/ads/accounts/bind-us',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({id,version,confirm:true,action:register?'registerScope':undefined})})
      const result=await response.json()
      if(response.ok)toast.success(result.message)
      else toast.error(result.message||'未确认绑定')
    }catch{toast.error('未收到结果，请刷新后核验绑定')}
    finally{setBinding(false);void reloadAccounts();void bindingStatus.refetch()}
  }
  const canAdmin = hasPerm('ads:admin');
  const canView = hasPerm('ads:view');

  const { data: accounts, error: accountError, isLoading: accLoading, refetch: reloadAccounts } = useAdsAccounts({});
  const { data: marketplaces, error: marketError, isLoading: mpLoading, isError: mpError, refetch: reloadMarkets } = useAdsMarketplaces();
  const accountList = accounts?.items ?? [];
  const target=accountList.find(a=>a.marketplaceId==='ATVPDKIKX0DER'&&a.isActive)
  const bindingStatus=useQuery({
    queryKey:['ads-us-binding',target?.id,target?.accountVersion],
    enabled:process.env.NODE_ENV==='development'&&canAdmin&&!!target&&!accountError,
    retry:false,gcTime:0,refetchOnWindowFocus:'always',
    queryFn:async({signal})=>{
      const res=await fetch('/api/v1/ads/accounts/bind-us?id='+encodeURIComponent(target!.id)+'&version='+encodeURIComponent(target!.accountVersion||''),{cache:'no-store',signal})
      const data=await res.json()
      if(typeof data.message!=='string')throw Error()
      return {message:data.message as string,scope:res.ok?data.scope:undefined,canRegister:res.ok&&data.canRegister===true}
    }
  })
  const marketplaceList = marketplaces?.items ?? [];

  const us = marketplaceList.find(m => m.code === 'US' && m.marketplaceId === 'ATVPDKIKX0DER')
  const createAccount = useCreateAdAccount();
  const updateAccount = useUpdateAdAccount();
  const deleteAccount = useDeleteAdAccount();
  const createMarketplace = useCreateMarketplace();
  const updateMarketplace = useUpdateMarketplace();
  const deleteMarketplace = useDeleteMarketplace();

  // 账户编辑弹窗
  const [accDialog, setAccDialog] = useState<{ open: boolean; id?: string }>({ open: false });
  const [accForm, setAccForm] = useState({
    name: '',
    marketplaceId: '',
    externalId: '',
    clientId: '',
    clientSecret: '',
    refreshToken: '',
  });

  const [verification, setVerification] = useState<{ form: typeof accForm; message: string; busy: boolean }>()
  const [grant, setGrant] = useState<{ticket:string; url:string; expires?:number; binding?:{id:string;name:string;version:string;profileId:string}; profiles?:{country:string;name:string;id:string}[]}>()
  const [returned, setReturned] = useState('')
  const [choice,setChoice] = useState('')
  const [busy,setBusy] = useState(false)
  const [notice,setNotice] = useState('')
  const loginLink = <a className="underline font-medium" href="/login?reauth=1" target="_blank" rel="noopener noreferrer">在新标签页登录 ERP</a>
  const sessionExpired = [accountError, marketError].some(error => error && 'status' in error && error.status === 401)
  const resetGrant = () => {
    setGrant(undefined)
    setReturned('')
    setChoice('')
    setNotice('')
  }
  const authorize = async (action:'start'|'exchange'|'save'|'bind'|'cancel') => {
    setBusy(true)
    setNotice('')
    try {
      const data = action==='start' ? {clientId:accForm.clientId,clientSecret:accForm.clientSecret,target:accDialog.id}
        : action==='exchange' ? {url:returned.trim()} : {profileId:choice,name:accForm.name}
      const res=await fetch('/api/v1/ads/oauth',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:action==='bind'?'save':action,ticket:grant?.ticket,...data,
          ...(action==='bind'?{bindId:grant?.binding?.id,version:grant?.binding?.version}:{})})})
      const result=await res.json()
      if(action==='cancel') { resetGrant(); return }
      if(res.status===401) {setNotice('ERP 登录已失效。请在同一浏览器登录 ERP 后回到这里重试。');return}
      if(res.status===410) {
        const expired = grant?.expires && Date.now() >= grant.expires
        resetGrant()
        setNotice(expired ? 'ERP 的 10 分钟授权窗口已结束，请重新发起授权。' : result.message)
        return
      }
      if(res.status===409 && grant && result.binding) {
        setGrant({...grant,binding:result.binding})
        return
      }
      if(!res.ok) {setNotice(result.message || '授权失败，请重新登录');return}
      if(action==='start') setGrant({ticket:result.ticket,url:result.url,expires:result.expires})
      if(action==='exchange' && grant) {
        setGrant({...grant,profiles:result.profiles})
        setChoice(result.profiles.length===1 ? result.profiles[0].id : '')
        setReturned('')
      }
      if(action==='save' || action==='bind') {
        resetGrant()
        setAccDialog({open:false})
        setAccForm({name:'',marketplaceId:'',externalId:'',clientId:'',clientSecret:'',refreshToken:''})
        setVerification(undefined)
        void reloadAccounts()
        toast.success('广告授权已保存')
      }
    } catch {setNotice('连接异常，请重试')} finally {setBusy(false)}
  }
  const closeAccount = () => {
    if (busy) return
    if (grant) void authorize('cancel')
    resetGrant()
    setAccDialog({ open: false })
    setVerification(undefined)
    setAccForm({ name: '', marketplaceId: '', externalId: '', clientId: '', clientSecret: '', refreshToken: '' })
  }
  const verify = async () => {
    if (!us || (accForm.marketplaceId && accForm.marketplaceId !== us.marketplaceId)) return
    const candidate = { ...accForm, marketplaceId: us.marketplaceId }
    setVerification({ form: accForm, message: '正在验证…', busy: true })
    let message = '验证失败，请稍后重试'
    try {
      const response = await fetch('/api/v1/ads/accounts/verify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(candidate),
      })
      const result = await response.json()
      message = result.message || message
      if (response.ok && result.success === true) {
        setAccForm(current => current === accForm ? candidate : current)
        setVerification(prev => prev?.form === accForm ? { form: candidate, message, busy: false } : prev)
        return
      }
    } catch { /* Keep a generic message on network errors. */ }
    setVerification(prev => prev?.form === accForm ? { form: accForm, message, busy: false } : prev)
  }
  const importAds = async (file: File) => {
    try {
      if (file.size > 65536) throw new Error()
      const data = JSON.parse(await file.text())
      const fields = {
        clientId: data.clientId ?? data.client_id ?? data.ADS_LWA_CLIENT_ID,
        clientSecret: data.clientSecret ?? data.client_secret ?? data.ADS_LWA_CLIENT_SECRET,
        refreshToken: data.refreshToken ?? data.refresh_token ?? data.ADS_REFRESH_TOKEN,
        externalId: data.profileId ?? data.profile_id ?? data.ADS_PROFILE_ID,
      }
      if (!Object.values(fields).every(v => typeof v === 'string' && v.trim()) ||
          !/^\d{1,24}$/.test(fields.externalId)) throw new Error()
      setAccForm(current => current === accForm ? { ...current, ...fields } : current)
    } catch {
      toast.error('请使用 64 KB 以内的广告 JSON 文件，四项均为字符串，Profile ID 仅含数字')
    }
  }

  const openCreate = () => {
    setAccForm({ name: '', marketplaceId: '', externalId: '', clientId: '', clientSecret: '', refreshToken: '' });
    setAccDialog({ open: true });
  };

  const openEdit = (a: { id: string; name: string; marketplaceId: string; externalId: string | null; isActive: boolean; createdAt?: string }) => {
    setAccForm({
      name: a.name,
      marketplaceId: a.marketplaceId,
      externalId: a.externalId ?? '',
      clientId: '',
      clientSecret: '',
      refreshToken: '',
    });
    setAccDialog({ open: true, id: a.id });
  };

  const saveAccount = async () => {
    try {
      if (accDialog.id) {
        await updateAccount.mutateAsync({ id: accDialog.id, data: accForm });
        toast.success('账户更新成功');
      } else {
        await createAccount.mutateAsync(accForm);
        toast.success('账户创建成功');
      }
      closeAccount();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  const removeAccount = async (id: string, name: string) => {
    if (!confirm(`确认删除广告账户「${name}」？数据保留可追溯（软删除）`)) return;
    try {
      await deleteAccount.mutateAsync(id);
      toast.success('账户已删除');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  if (!canView) {
    return <div className="py-16 text-center text-muted-foreground">无权查看广告站点管理（需 ads:view 权限）</div>;
  }

  return (
    <div className="space-y-6 fade-in">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">站点管理</h1>
          <p className="text-sm text-muted-foreground">Amazon Ads API 独立授权，与订单、库存的 SP-API 分开配置</p>
        </div>
        {canAdmin && (
          <Button className="ml-auto" onClick={openCreate} disabled={createAccount.isPending}>
            新建广告账户
          </Button>
        )}
      </div>

      {sessionExpired && <p role="alert">ERP 登录已失效，暂时无法加载账户和站点。{loginLink}</p>}
      {process.env.NODE_ENV==='development'&&canAdmin&&target?.accountVersion&&!sessionExpired&&!accountError&&(
        <section id="us-binding" aria-label="美国站店铺绑定" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-primary/30 bg-muted/40 p-4">
          <div className="min-w-0 space-y-1">
            <h2 className="break-words font-semibold">美国站店铺绑定 · {target.name}</h2>
            <p role="status" className="text-sm">{binding||bindingStatus.isFetching?'正在核对店铺…':bindingStatus.isError?'无法核对绑定状态':bindingStatus.data?.message}</p>
            {!binding&&!bindingStatus.isFetching&&bindingStatus.isSuccess&&<>
              {bindingStatus.data.scope==='missing'&&(bindingStatus.data.canRegister?
                <Button variant="outline" onClick={()=>bindOwner(target.id,target.accountVersion!,true)}>登记广告账户范围</Button>
                :<p className="text-sm">账户范围尚未登记。需负责人授权后启用登记入口。</p>)}
              {bindingStatus.data.scope==='present'&&<a className="underline" href="/settings/roles">账户范围已登记，前往角色管理核对授权</a>}
              {['blocked','conflict'].includes(bindingStatus.data.scope)&&<p>账户版本或权限目录存在冲突，请刷新核对。</p>}
            </>}
            <p className="text-sm text-muted-foreground">由超级管理员核对广告与订单所属卖家。保留历史订单，不修改投放。</p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button disabled={binding} onClick={()=>bindOwner(target.id,target.accountVersion!)}>{binding?'正在核验…':'绑定美国站店铺'}</Button>
            <a href="/ads/dashboard" className="text-sm underline">前往广告数据看板</a>
          </div>
        </section>
      )}
      {/* 广告账户列表 */}
      <div>
        <h2 className="mb-2 text-lg font-medium">广告账户</h2>
        {accLoading ? (
          <Skeleton className="h-32 w-full" />
        ) : accountList.length === 0 ? (
          <div className="rounded-lg border py-10 text-center text-muted-foreground">暂无广告账户，点击右上角新建</div>
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <table className="table-auto w-full text-sm">
              <thead className="bg-muted/50">
                <tr>
                  <th className="px-3 py-2 text-left whitespace-nowrap">名称</th>
                  <th className="px-3 py-2 text-left">站点</th>
                  <th className="px-3 py-2 text-left">状态</th>
                  <th className="px-3 py-2 text-left">profileId</th>
                  <th className="px-3 py-2 text-left">创建时间</th>
                  {canAdmin && <th className="px-3 py-2 text-right">操作</th>}
                </tr>
              </thead>
              <tbody>
                {accountList.map(a => (
                  <tr key={a.id} className="border-t">
                    <td className="px-3 py-2 font-medium truncate max-w-[200px]">{a.name}</td>
                    <td className="px-3 py-2">{a.marketplace?.name ?? a.marketplaceId}</td>
                    <td className="px-3 py-2">
                      <Badge variant={a.isActive ? 'default' : 'secondary'}>{a.isActive ? '启用' : '停用'}</Badge>
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">{a.externalId ?? '-'}</td>
                    <td className="px-3 py-2 text-muted-foreground">{fmtDate(a.createdAt)}</td>
                    {canAdmin && (
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        {process.env.NODE_ENV==='development'&&a.marketplaceId==='ATVPDKIKX0DER'&&a.isActive&&a.accountVersion&&
                          <Button size="sm" variant="outline" disabled={binding} onClick={()=>bindOwner(a.id,a.accountVersion!)}>
                            {binding?'核验中…':'核验并绑定美国站店铺'}
                          </Button>}
                        <Button size="sm" variant="outline" onClick={() => openEdit(a)}>编辑</Button>
                        <Button size="sm" variant="ghost" className="text-destructive" onClick={() => removeAccount(a.id, a.name)}>删除</Button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* marketplace 列表（只读展示 + admin 可编辑） */}
      <div>
        <h2 className="mb-2 text-lg font-medium">站点配置（marketplace）</h2>
        {mpLoading ? (
          <Skeleton className="h-24 w-full" />
        ) : (
          <div className="overflow-x-auto rounded-lg border">
            <table className="table-auto w-full text-sm">
              <thead className="bg-muted/50">
                <tr>
                  <th className="px-3 py-2 text-left">Code</th>
                  <th className="px-3 py-2 text-left">名称</th>
                  <th className="px-3 py-2 text-left">marketplaceId</th>
                  <th className="px-3 py-2 text-left">货币</th>
                  <th className="px-3 py-2 text-left">广告端点</th>
                  <th className="px-3 py-2 text-left">状态</th>
                </tr>
              </thead>
              <tbody>
                {marketplaceList.map(m => (
                  <tr key={m.id} className="border-t">
                    <td className="px-3 py-2 font-mono">{m.code}</td>
                    <td className="px-3 py-2">{m.name}</td>
                    <td className="px-3 py-2 font-mono text-xs">{m.marketplaceId}</td>
                    <td className="px-3 py-2">{m.currency}</td>
                    <td className="px-3 py-2 text-xs text-muted-foreground truncate max-w-[220px]">{m.adEndpoint}</td>
                    <td className="px-3 py-2">
                      <Badge variant={m.isActive ? 'default' : 'secondary'}>{m.isActive ? '启用' : '停用'}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="mt-1 text-xs text-muted-foreground">
          预设站点 US/CA/BR/UK/DE/FR/ES/IT/JP（marketplaceId 已内置）；增删改需 ads:admin
        </p>
      </div>

      {/* 账户编辑弹窗 */}
      <Dialog key={accDialog.id ?? 'new'} open={accDialog.open} onOpenChange={o => { if (!o) closeAccount() }}>
        <DialogContent className="max-w-md max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{accDialog.id ? '编辑广告账户' : '新建广告账户'}</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div>
              <Label>账户名称</Label>
              <Input value={accForm.name} onChange={e => setAccForm({ ...accForm, name: e.target.value })} placeholder="如：美国站主账号" />
            </div>
            {!grant && <>
            <div>
              <Label>Client ID（加密存储）</Label>
              <Input value={accForm.clientId} onChange={e => setAccForm({ ...accForm, clientId: e.target.value })} placeholder={accDialog.id ? '留空保持不变' : ''} />
            </div>
            <div>
              <Label>Client Secret（加密存储）</Label>
              <Input type="password" value={accForm.clientSecret} onChange={e => setAccForm({ ...accForm, clientSecret: e.target.value })} placeholder={accDialog.id ? '留空保持不变' : ''} />
            </div>
            {process.env.NODE_ENV === 'development' && <>
              <p className="text-sm">北美广告授权 · 请先在亚马逊 Web 设置的「允许返回 URL」添加 <code>https://www.amazon.com/</code>。仅需应用 ID 和密钥。</p>
              <Button onClick={() => authorize('start')} disabled={busy || !accForm.clientId.trim() || !accForm.clientSecret.trim()}>开始亚马逊广告授权</Button>
            </>}
            </>}
            {grant && <div className="space-y-3">
              {!grant.profiles ? <>
                <a className="block underline text-blue-600" href={grant.url} target="_blank" rel="noopener noreferrer">打开亚马逊并同意授权 ↗</a>
                <p className="text-sm">同意后复制含 code 和 state 的返回网址，仅粘贴在这里。请立即提交。{grant.expires && <>ERP 会话截止至 {new Date(grant.expires).toLocaleTimeString()}。</>}若仍在 /ap/oa 错误页，请展开 Show Details。出现 unknown scope 时，请核对广告应用的 Campaign Management 权限。</p>
                <Input type="password" aria-label="授权返回网址" autoComplete="off" placeholder="粘贴完整返回网址" value={returned} onChange={e=>setReturned(e.target.value)}/>
                <Button disabled={busy || !returned.trim()} onClick={()=>authorize('exchange')}>获取广告账户与站点</Button>
              </> : <>
                <Label htmlFor="ad-profile">已授权的北美广告账户</Label>
                <select id="ad-profile" className="w-full border rounded p-2 bg-background" value={choice} disabled={busy} onChange={e=>{setChoice(e.target.value);setGrant({...grant,binding:undefined});setNotice('')}}>
                  <option value="">请选择绑定账户</option>
                  {grant.profiles.map(p=><option key={p.id} value={p.id}>{p.country} · {p.name} · {p.id}</option>)}
                </select>
                {grant.binding && grant.binding.profileId===choice ? <>
                  <p role="alert">该站点已有账户「{grant.binding.name}」。绑定将更新该账户的 Profile 和广告凭据，保留原名称及历史记录。</p>
                  <Button disabled={busy} onClick={()=>authorize('bind')}>确认绑定到现有账户</Button>
                </> : <Button disabled={busy || !choice || !accForm.name.trim()} onClick={()=>authorize('save')}>确认绑定并保存</Button>}
              </>}
              <Button variant="outline" disabled={busy} onClick={()=>authorize('cancel')}>重新开始</Button>
            </div>}
            {notice && <p role="alert" className="text-sm text-red-600">{notice} {notice.startsWith('ERP 登录已失效') && loginLink}</p>}
            {!grant && <details className="space-y-3"><summary className="cursor-pointer text-sm">手动配置站点或导入已有令牌</summary>
            <div>
              <Label>Ads profileId（外部 ID）</Label>
              <Input value={accForm.externalId} onChange={e => setAccForm({ ...accForm, externalId: e.target.value })} placeholder="手动验证时填写" />
            </div>
            <div>
              <Label htmlFor="ad-market">广告站点</Label>
              <select id="ad-market" className="block w-full rounded-md border bg-background px-3 py-2 text-sm"
                value={accForm.marketplaceId} disabled={mpLoading || mpError || verification?.busy}
                onChange={e => setAccForm({ ...accForm, marketplaceId: e.target.value })}>
                <option value="">{mpLoading ? '加载中…' : '验证美国站后自动填入，或手动选择'}</option>
                {marketplaceList.map(m => (
                  <option key={m.id} value={m.marketplaceId}>{m.name}（{m.code}）</option>
                ))}
              </select>
              {!mpLoading && (mpError || !marketplaceList.length) &&
                <Button variant="outline" onClick={() => void reloadMarkets()}>未取得站点，点击重试</Button>}
              {accForm.marketplaceId && accForm.marketplaceId !== us?.marketplaceId &&
                <p className="text-sm">目前仅美国站支持在线验证，其他站点可手动配置。</p>}
            </div>
            <div>
              <Label>Refresh Token（加密存储）</Label>
              <Input type="password" value={accForm.refreshToken} onChange={e => setAccForm({ ...accForm, refreshToken: e.target.value })} placeholder={accDialog.id ? '留空保持不变' : ''} />
            </div>
            <p className="text-xs text-muted-foreground">可选导入本地 JSON，使用 clientId、clientSecret、refreshToken、profileId 四个字符串。导入仅填表。验证需填齐四项，只读取美国站 Profile，不改动投放。</p>
            <Input type="file" accept=".json" aria-label="导入广告配置" onChange={e => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) void importAds(file)
            }} />
            <Button variant="outline" onClick={verify} disabled={!us || verification?.busy || (!!accForm.marketplaceId && accForm.marketplaceId !== us.marketplaceId)}>验证美国站连接</Button>
            {verification?.form === accForm && <p role="status">{verification.message}</p>}
            </details>}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => closeAccount()}>取消</Button>
            {!grant && <Button onClick={saveAccount} disabled={busy || (!!accForm.clientSecret && !accForm.refreshToken) || verification?.busy || !marketplaceList.some(m => m.marketplaceId === accForm.marketplaceId) || createAccount.isPending || updateAccount.isPending}>保存</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ToastContainer toasts={toasts} removeToast={removeToast} />
    </div>
  );
}
