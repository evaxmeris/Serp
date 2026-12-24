import {createHash} from 'node:crypto'
export function groupReference(profile:string,campaign:string,group:string){
  return createHash('sha256').update(JSON.stringify(['us-sp-group',profile,campaign,group])).digest('hex')
}
// Fixed read operations only. No caller-selected hosts, paths or mutation bodies.
type Credentials = {clientId:string;clientSecret:string;refreshToken:string;externalId:string}
export class AdsReadError extends Error {}
export async function usSession(c:Credentials, request:typeof fetch=fetch) {
  const options={cache:'no-store',redirect:'error',signal:AbortSignal.timeout(30000)} as const
  const token=await request('https://api.amazon.com/auth/o2/token',{...options,method:'POST',
    body:new URLSearchParams({grant_type:'refresh_token',client_id:c.clientId,client_secret:c.clientSecret,refresh_token:c.refreshToken})})
  if(!token.ok) throw new AdsReadError('刷新授权失败 '+token.status)
  const access=(await token.json()).access_token
  if(typeof access!=='string'||!access) throw new AdsReadError('授权响应异常')
  const headers={Authorization:'Bearer '+access,'Amazon-Advertising-API-ClientId':c.clientId}
  const base='https://advertising-api.amazon.com'
  const profiles=await request(base+'/v2/profiles',{...options,headers})
  if(!profiles.ok) throw new AdsReadError('读取站点失败 '+profiles.status)
  const rows=JSON.parse((await profiles.text()).replace(/("profileId"\s*:\s*)(\d+)/g,'$1"$2"'))
  const matches=Array.isArray(rows)?rows.filter(p=>p?.countryCode==='US'&&p.currencyCode==='USD'&&p.profileId===c.externalId&&
    p.accountInfo?.marketplaceStringId==='ATVPDKIKX0DER'):[]
  if(matches.length!==1) throw new AdsReadError('美国站授权与绑定账户不符')
  const info=matches[0].accountInfo
  // 卖家标识仅用于服务端核对，禁止透传页面或输出原值。
  const sellerId=info.type==='seller'&&typeof info.id==='string'&&/^[A-Z0-9]+$/.test(info.id)?info.id:null
  return {base,headers,options,sellerId}
}

export async function readUSAds(c:Credentials, request:typeof fetch=fetch) {
  const {base,headers,options}=await usSession(c,request)
  async function list(key:'campaigns'|'adGroups'|'keywords'|'targetingClauses',path:string,kind:string,archivedIds?:string[]) {
    const media='application/vnd.sp'+kind+'.v3+json'
    const items:unknown[]=[]
    const seen=new Set<string>()
    let nextToken:string|undefined,total:number|null=null
    const maxResults=key==='keywords'?1000:100
    for(let page=0;page<(key==='keywords'?5:20);page++){
      const res=await request(base+'/sp/'+path+'/list',{...options,method:'POST',
        headers:{...headers,'Amazon-Advertising-API-Scope':c.externalId,Accept:media,'Content-Type':media},
        body:JSON.stringify({maxResults,stateFilter:{include:archivedIds?['ARCHIVED']:['ENABLED','PAUSED']},
          ...(archivedIds?{campaignIdFilter:{include:archivedIds}}:{}),nextToken})})
      if(!res.ok)return {status:res.status,total:null,more:false,items:[]}
      const data=JSON.parse(await res.text(),(k,v,ctx?:{source?:string})=>
        (k==='campaignId'||k==='adGroupId'||k==='keywordId'||k==='targetId')&&typeof v==='number'?ctx?.source??(Number.isSafeInteger(v)?String(v):null):v)
      const batch=data?.[key]
      if(!Array.isArray(batch)||batch.length>maxResults)throw new AdsReadError('列表响应异常')
      items.push(...batch)
      if(Number.isSafeInteger(data.totalResults)&&data.totalResults>=0){
        if(total!==null&&total!==data.totalResults)throw new AdsReadError('活动数量已变化，请重新读取')
        total=data.totalResults
      }
      const token=data.nextToken
      if(!token){
        if(total!==null&&total!==items.length)throw new AdsReadError('活动数量与平台不符，请重新读取')
        return {status:res.status,total:total??(token?null:items.length),more:!!token,items}
      }
      if(typeof token!=='string'||!token.trim()||seen.has(token))throw new AdsReadError('活动分页异常，请重新读取')
      seen.add(token)
      nextToken=token
    }
    return {status:200,total,more:true,items}
  }
  const [campaigns,groups,keywords,targets]=await Promise.all([
    list('campaigns','campaigns','Campaign'),list('adGroups','adGroups','AdGroup'),
    list('keywords','keywords','Keyword'),list('targetingClauses','targets','TargetingClause')])
  const metrics=[campaigns,groups,keywords,targets].map(({status,total,more,items})=>({status,total,more,loaded:items.length}))
  const ids=campaigns.items.map(item=>(item as {campaignId?:unknown})?.campaignId)
  const counts=new Map<unknown,number>()
  for(const id of ids)counts.set(id,(counts.get(id)??0)+1)
  if([...counts].some(([id,count])=>typeof id==='string'&&count>1))
    throw new AdsReadError('活动编号重复，请重新读取')
  const validId=(id:unknown):id is string=>typeof id==='string'&&/^[1-9][0-9]{0,29}$/.test(id)
  const byCampaign=new Map<string,{ref:string;id:string;name:string;state:string;bid:number|null}[]>()
  const groupIds=new Set<string>()
  const detached:{id:string;name:string;parent:string;keywordCount:number;archived:boolean;checked:boolean}[]=[]
  let unlinkedGroups=0,missingParents=0
  for(const item of groups.items){
    const g=item as {adGroupId?:unknown;campaignId?:unknown;name?:unknown;state?:unknown;defaultBid?:unknown}
    if(!validId(g?.adGroupId)){unlinkedGroups++;continue}
    if(groupIds.has(g.adGroupId))throw new AdsReadError('广告组编号重复，请重新读取')
    groupIds.add(g.adGroupId)
    if(!validId(g.campaignId)){unlinkedGroups++;continue}
    if(counts.get(g.campaignId)!==1){
      unlinkedGroups++;missingParents++
      detached.push({id:g.adGroupId,name:typeof g.name==='string'?g.name:'—',parent:g.campaignId,keywordCount:0,archived:false,checked:false})
      continue
    }
    const list=byCampaign.get(g.campaignId)??[]
    list.push({ref:groupReference(c.externalId,g.campaignId,g.adGroupId),id:g.adGroupId,name:typeof g.name==='string'?g.name:'—',
      state:g.state==='ENABLED'?'启用':g.state==='PAUSED'?'暂停':'未知',
      bid:typeof g.defaultBid==='number'&&Number.isFinite(g.defaultBid)&&g.defaultBid>=0?g.defaultBid:null})
    byCampaign.set(g.campaignId,list)
  }
  const parentsByGroup=new Map<string,string>()
  for(const [parent,items] of byCampaign)for(const group of items)parentsByGroup.set(group.id,parent)
  const orphanByGroup=new Map(detached.map(g=>[g.id,g]))
  const campaignStates=new Map(campaigns.items.map(item=>{
    const c=item as {campaignId?:unknown;state?:unknown}
    return [c.campaignId,c.state]
  }))
  const parentStates=new Map<string,string>()
  for(const [parent,items] of byCampaign)for(const group of items){
    const state=campaignStates.get(parent)
    parentStates.set(group.id,state==='PAUSED'?'活动暂停':group.state==='暂停'?'广告组暂停':
      state==='ENABLED'&&group.state==='启用'?'上级启用':'上级状态未知')
  }
  const keywordIds=new Set<string>()
  const keywordIssues={invalid:0,missingCampaign:0,missingGroup:0,conflict:0}
  const linkedKeywords=[]
  for(const item of keywords.items){
    const k=item as {keywordId?:unknown;campaignId?:unknown;adGroupId?:unknown;keywordText?:unknown;state?:unknown;matchType?:unknown;bid?:unknown}
    if(!validId(k?.keywordId)){keywordIssues.invalid++;continue}
    if(keywordIds.has(k.keywordId))throw new AdsReadError('关键词编号重复，请重新读取')
    keywordIds.add(k.keywordId)
    if(!validId(k.adGroupId)||!validId(k.campaignId)||typeof k.keywordText!=='string'||!k.keywordText.trim()){
      keywordIssues.invalid++;continue
    }
    if(!counts.has(k.campaignId)){
      const orphan=orphanByGroup.get(k.adGroupId)
      if(orphan?.parent===k.campaignId)orphan.keywordCount++
      keywordIssues.missingCampaign++;continue
    }
    if(!groupIds.has(k.adGroupId)){keywordIssues.missingGroup++;continue}
    if(parentsByGroup.get(k.adGroupId)!==k.campaignId){keywordIssues.conflict++;continue}
    linkedKeywords.push({parentState:parentStates.get(k.adGroupId)??'上级状态未知',id:k.keywordId,group:k.adGroupId,campaign:k.campaignId,text:k.keywordText,
      state:k.state==='ENABLED'?'启用':k.state==='PAUSED'?'暂停':'未知',
      match:k.matchType==='EXACT'?'精准':k.matchType==='PHRASE'?'词组':k.matchType==='BROAD'?'广泛':'未知',
      bid:typeof k.bid==='number'&&Number.isFinite(k.bid)&&k.bid>0?k.bid:null})
  }
  const linkedTargets=[]
  const targetIds=new Set<string>()
  const targetIssues={invalid:0,missingCampaign:0,missingGroup:0,conflict:0}
  for(const item of targets.items){
    const t=item as {targetId?:unknown;campaignId?:unknown;adGroupId?:unknown;state?:unknown;bid?:unknown;expressionType?:unknown;expression?:unknown}
    if(!validId(t?.targetId)){targetIssues.invalid++;continue}
    if(targetIds.has(t.targetId))throw new AdsReadError('定向编号重复，请重新读取')
    targetIds.add(t.targetId)
    if(!validId(t.campaignId)||!validId(t.adGroupId)||!Array.isArray(t.expression)||!t.expression.length||
      !t.expression.every(e=>typeof e?.type==='string'&&e.type.trim()&&(e.value==null||typeof e.value==='string'))){
      targetIssues.invalid++;continue
    }
    if(!counts.has(t.campaignId)){targetIssues.missingCampaign++;continue}
    if(!groupIds.has(t.adGroupId)){targetIssues.missingGroup++;continue}
    if(parentsByGroup.get(t.adGroupId)!==t.campaignId){targetIssues.conflict++;continue}
    linkedTargets.push({parentState:parentStates.get(t.adGroupId)??'上级状态未知',id:t.targetId,group:t.adGroupId,campaign:t.campaignId,
      expression:t.expression.map(e=>e.value?e.type+' = '+e.value:e.type).join(' · '),
      kind:t.expressionType==='AUTO'?'自动':t.expressionType==='MANUAL'?'手动':'未知',
      state:t.state==='ENABLED'?'启用':t.state==='PAUSED'?'暂停':'未知',
      bid:typeof t.bid==='number'&&Number.isFinite(t.bid)&&t.bid>0?t.bid:null})
  }
  // 仅核对缺失的父活动，归档活动不参与当前预算。查询失败保留待核实状态。
  const parents=[...new Set(detached.map(g=>g.parent))].slice(0,100)
  if(parents.length&&campaigns.status===200&&!campaigns.more){
    try{
      const archived=await list('campaigns','campaigns','Campaign',parents)
      const verified=new Set<string>()
      if(archived.status===200&&!archived.more){
        for(const item of archived.items){
          const row=item as {campaignId?:unknown;state?:unknown}
          if(!validId(row?.campaignId)||!parents.includes(row.campaignId)||row.state!=='ARCHIVED'||verified.has(row.campaignId))
            throw new AdsReadError('归档活动响应异常')
          verified.add(row.campaignId)
        }
        for(const group of detached)if(parents.includes(group.parent)){
          group.checked=true
          group.archived=verified.has(group.parent)
        }
      }
    }catch{/* 不把未核实的父活动推定为已归档。 */}
  }
  return {at:new Date().toISOString(),metrics,linkedTargets,targetIssues,unlinkedGroups,missingParents,detached,linkedKeywords,keywordIssues,campaigns:campaigns.items.map(item=>{
    const row=item as {campaignId?:unknown;name?:unknown;state?:unknown;budget?:{budget?:unknown;budgetType?:unknown}}
    const id=row.campaignId
    return {campaignId:validId(id)?id:null,groups:validId(id)?byCampaign.get(id)??[]:[],
      name:typeof row.name==='string'?row.name:'—',state:row.state==='ENABLED'?'启用':row.state==='PAUSED'?'暂停':'未知',
      budget:typeof row.budget?.budget==='number'?row.budget.budget:null,daily:row.budget?.budgetType==='DAILY'}
  })}
}

// 同文本配置只反映查询时的设置，不能证明报告期间的实际投放状态。
export async function keywordIndex(session:Awaited<ReturnType<typeof usSession>>,profile:string,request:typeof fetch,scope:'keywords'|'negativeKeywords'|'campaignNegativeKeywords'='keywords'){
  const campaign=scope==='campaignNegativeKeywords'
  const negative=scope!=='keywords'
  const index=new Map<string,Set<string>>()
  const seen=new Set<string>()
  const media=campaign?'application/vnd.spCampaignNegativeKeyword.v3+json':negative?'application/vnd.spNegativeKeyword.v3+json':'application/vnd.spKeyword.v3+json'
  const resource=campaign?'campaignNegativeKeywords':negative?'negativeKeywords':'keywords'
  let loaded=0,parsed=0
  let nextToken:string|undefined
  const deadline=AbortSignal.timeout(12000)
  for(let page=0;page<5;page++){
    const response=await request(session.base+'/sp/'+resource+'/list',{...session.options,signal:deadline,method:'POST',
      headers:{...session.headers,'Amazon-Advertising-API-Scope':profile,Accept:media,'Content-Type':media},
      body:JSON.stringify({maxResults:negative?100:1000,stateFilter:{include:negative?['ENABLED']:['ENABLED','PAUSED']},nextToken})})
    if(!response.ok)throw new AdsReadError('关键词状态暂不可用')
    const result=JSON.parse(await response.text(),(k,v,context?:{source?:string})=>
      (k==='campaignId'||k==='adGroupId')&&typeof v==='number'?context?.source??(Number.isSafeInteger(v)?String(v):null):v)
    if(!Array.isArray(result?.[resource]))throw new AdsReadError('关键词列表格式异常')
    loaded+=result[resource].length
    for(const item of result[resource]){
      if(typeof item?.keywordText!=='string'||!item.keywordText.trim()||!/^\d+$/.test(item.campaignId)||(!campaign&&!/^\d+$/.test(item.adGroupId)))continue
      const match=negative?(item.matchType==='NEGATIVE_EXACT'?'否定精准':item.matchType==='NEGATIVE_PHRASE'?'否定词组':null):
        item.matchType==='EXACT'?'精准':item.matchType==='PHRASE'?'词组':item.matchType==='BROAD'?'广泛':null
      if(!match||(negative&&item.state!=='ENABLED')||!['ENABLED','PAUSED'].includes(item.state))continue
      const key=[item.campaignId,campaign?"*":item.adGroupId,item.keywordText.trim().toLowerCase()].join(':')
      const values=index.get(key)??new Set<string>()
      values.add((campaign?'活动':'')+match+(item.state==='ENABLED'?'启用':'暂停'))
      parsed++
      index.set(key,values)
    }
    if(!result.nextToken)return {index,loaded,more:parsed!==loaded||(result.totalResults!=null&&Number(result.totalResults)!==loaded)}
    if(typeof result.nextToken!=='string'||seen.has(result.nextToken))break
    nextToken=result.nextToken
    seen.add(result.nextToken)
  }
  return {index,loaded,more:true}
}

export type PromotedProduct={sku:string;asin:string;stock?:string;state:'ENABLED'|'PAUSED'}
export async function promotedProducts(session:Awaited<ReturnType<typeof usSession>>,profile:string,request:typeof fetch=fetch){
  const media='application/vnd.spProductAd.v3+json'
  const result=new Map<string,PromotedProduct[]>()
  const tokens=new Set<string>(),seen=new Set<string>()
  let nextToken:string|undefined,expected:number|undefined
  for(let page=0;page<20;page++){
    const response=await request(session.base+'/sp/productAds/list',{method:'POST',redirect:'error',cache:'no-store',
      signal:AbortSignal.timeout(15000),headers:{...session.headers,'Amazon-Advertising-API-Scope':profile,Accept:media,'Content-Type':media},
      body:JSON.stringify({maxResults:100,stateFilter:{include:['ENABLED','PAUSED']},nextToken})})
    if(!response.ok)throw new AdsReadError('推广商品列表不可用')
    const data=JSON.parse(await response.text(),(k,v,ctx?:{source?:string})=>
      ['campaignId','adGroupId','adId'].includes(k)&&typeof v==='number'?ctx?.source??(Number.isSafeInteger(v)?String(v):null):v)
    if(!Array.isArray(data?.productAds)||data.productAds.length>100)throw Error('商品列表异常')
    if(data.totalResults!=null){
      if(!Number.isSafeInteger(data.totalResults)||data.totalResults<0||expected!==undefined&&expected!==data.totalResults)throw Error('商品数量变化')
      expected=data.totalResults
    }
    for(const ad of data.productAds){
      if(![ad?.adId,ad?.campaignId,ad?.adGroupId].every(id=>typeof id==='string'&&/^\d{1,32}$/.test(id))||
        seen.has(ad.adId)||!['ENABLED','PAUSED'].includes(ad.state))throw Error('商品广告标识异常')
      seen.add(ad.adId)
      const ref=groupReference(profile,ad.campaignId,ad.adGroupId)
      const group=result.get(ref)??[]
      group.push({sku:typeof ad.sku==='string'&&ad.sku.trim()===ad.sku&&ad.sku.length<=128&&!/[\u0000-\u001f]/.test(ad.sku)?ad.sku:'',
        asin:typeof ad.asin==='string'&&/^[A-Z0-9]{10}$/.test(ad.asin)?ad.asin:'',state:ad.state})
      result.set(ref,group)
    }
    nextToken=data.nextToken
    if(nextToken==null||nextToken===''){
      if(expected!==undefined&&seen.size!==expected)throw Error('商品列表不完整')
      return result
    }
    if(typeof nextToken!=='string'||tokens.has(nextToken))throw Error('商品列表重复分页')
    tokens.add(nextToken)
  }
  throw Error('商品列表未读取完整')
}
