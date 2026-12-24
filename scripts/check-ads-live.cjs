// Run with node --env-file=.env scripts/check-ads-live.cjs. Outputs counts only.
const ts=require('typescript'),fs=require('node:fs')
function load(file){
  const out={}
  const source=ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText
  new Function('exports','require',source)(out,name=>name==='./inventory-diff'?load('src/lib/ads/inventory-diff.ts'):name==='./bid-market'?load('src/lib/ads/bid-market.ts'):name==='./base'?load('src/lib/sync/adapters/base.ts'):name==='./live-read'?live:name==='./report-json'?load('src/lib/ads/report-json.ts'):name==='./term-insights'?load('src/lib/ads/term-insights.ts'):require(name))
  return out
}
const live=load('src/lib/ads/live-read.ts')
const {readUSAds,AdsReadError}=live
const {decrypt}=load('src/lib/crypto-utils.ts')
const db=new(require('@prisma/client').PrismaClient)()
async function run(){
  const records=await db.adAccount.findMany({where:{platformCode:'amazon',marketplaceId:'ATVPDKIKX0DER',deletedAt:null,isActive:true,
    marketplace:{is:{isActive:true,code:'US',currency:'USD'}}},select:{id:true,platformAccountId:true,clientId:true,clientSecret:true,refreshToken:true,externalId:true}})
  if(records.length!==1)throw Error()
  const a=records[0]
  for(const k of ['clientId','clientSecret','refreshToken']){
    if(!/^[a-f0-9]{60,}$/.test(a[k]))throw Error()
    const plain=decrypt(a[k])
    if(!plain||plain===a[k])throw Error()
    a[k]=plain
  }
  if((process.argv.includes('--preview-missing')||process.argv.includes('--preview-fba'))&&!process.argv.includes('--owner-check'))throw Error()
  if(process.argv.includes('--seller-check')||process.argv.includes('--owner-check')){
    const {sellerId}=await live.usSession(a)
    if(!sellerId||!/^[A-Z0-9]{2,32}$/.test(sellerId))throw Error()
    const key={platformCode:'amazon',marketplaceId:'ATVPDKIKX0DER'}
    const site=await db.platformSyncConfig.findUnique({where:{platformCode_marketplaceId:key},select:{id:true,updatedAt:true,enabled:true,credentials:true}})
    if(!site?.enabled)throw Error()
    const credentials=load('src/lib/crypto-utils.ts').decryptCredentials(site.credentials)
    if((credentials.region||'na').toLowerCase()!=='na'||credentials.sellerId&&credentials.sellerId!==sellerId)throw Error()
    const adapter=load('src/lib/sync/adapters/amazon.ts').amazonAdapter
    adapter.log=()=>{}
    if(process.argv.includes('--owner-check')){
      const end=Date.now()-3*86400000
      const rows=await adapter.fetchUsFinanceAudit({...key,credentials},new Date(end-7*86400000),new Date(end))
      const shops=await db.platformAccount.findMany({where:{platformType:'AMAZON',accountId:key.marketplaceId},
        select:{shopId:true,id:true,isTest:true,isActive:true,updatedAt:true}})
      const shop=shops.length===1?shops[0]:null
      const conflicts=await db.platformOrder.count({where:{...key,OR:[{sellerId:{not:sellerId}},...(shop?[{platformAccountId:{not:shop.id}}]:[])]}})
      console.log({sellerAgreement:rows.length>0&&rows.every(t=>t.seller===sellerId),financeRows:rows.length,
        merchantConfigured:credentials.sellerId===sellerId,shopCandidates:shops.length,
        activeShop:!!shop?.isActive&&!shop.isTest,shopMatches:shop?.shopId===sellerId,
        legacyShop:shop?.shopId===key.marketplaceId,adsLinked:!!shop&&a.platformAccountId===shop.id,
        conflictingAdsLink:!!a.platformAccountId&&shop?.id!==a.platformAccountId,conflicts})
      if(process.argv.includes('--preview-missing')||process.argv.includes('--preview-fba')){
        if(!shop?.isActive||shop.isTest||a.platformAccountId!==shop.id||shop.shopId!==sellerId||
          credentials.sellerId!==sellerId||!rows.length||!rows.every(t=>t.seller===sellerId)||conflicts)throw Error()
      }
      if(process.argv.includes('--preview-fba')){
        if(credentials.marketplaceId!==key.marketplaceId||typeof site.credentials!=='string'||
          !/^(?:[a-f0-9]{2}){30,}$/i.test(site.credentials)||
          !require('node:util').isDeepStrictEqual(JSON.parse(decrypt(site.credentials)),credentials))throw Error()
        const current=await adapter.fetchInventorySnapshots({...key,credentials})
        const local=await db.platformInventorySnapshot.findMany({where:key,select:{id:true,updatedAt:true,fcDetail:true,
          sku:true,fnsku:true,asin:true,availableQty:true,reservedQty:true,inboundQty:true}})
        const {inventoryReview}=load('src/lib/ads/inventory-review.ts')
        const result=inventoryReview({marketplaceId:key.marketplaceId,configId:site.id,version:site.updatedAt,
          sealed:true,sellerId,configuredSite:credentials.marketplaceId,accounts:shops},local,current)
        const {legacy,conflicts,unmatched,digest}=result.review
        const count=status=>result.items.filter(r=>r.status===status).length
        console.log({local:local.length,live:current.length,legacy,conflicts,unmatched,reviewable:!!digest,
          quantityChanges:count('数量变化'),identifierIssues:count('标识待核对'),onlyLocal:count('仅 ERP'),
          onlyLive:result.items.filter(r=>!r.local).length})
      }
      if(process.argv.includes('--preview-missing')){
        // 仅预检。逐笔使用已核实的店铺在平台查询，不保存订单、买家、商品或价格。
        const candidates=await db.platformOrder.findMany({where:{...key,platformType:'AMAZON',platformAccountId:shop.id,
          sellerId:null,status:'SHIPPED',currency:'USD',items:{equals:[]}},
          select:{platformOrderId:true,orderedAt:true,totalAmount:true},orderBy:[{orderedAt:'desc'},{id:'asc'}],take:101})
        const summary={sample:Math.min(100,candidates.length),more:candidates.length>100,matched:0,mismatch:0,failed:0,lines:0}
        for(const [index,row] of candidates.slice(0,100).entries()){
          if(index)await new Promise(resolve=>setTimeout(resolve,2100))
          let order
          try{order=await adapter.fetchOrderDetail(row.platformOrderId,{...key,credentials},true)}
          catch{if(++summary.failed>=2)break;continue}
          if(!row.orderedAt||+row.orderedAt!==+order.createdAt||order.currency!=='USD'||order.status!=='SHIPPED'||
            !row.totalAmount.equals(order.totalAmount)){summary.mismatch++;continue}
          summary.matched++
          summary.lines+=order.items.length
        }
        console.log({...summary,unchecked:summary.sample-summary.matched-summary.mismatch-summary.failed})
      }
      return
    }
    const config={...key,credentials:{...credentials,sellerId}}
    const listings=await adapter.fetchListingSnapshots(config)
    const liveRows=await adapter.fetchInventorySnapshots(config)
    const local=await db.platformInventorySnapshot.findMany({where:key,select:{sku:true,asin:true}})
    const {listingScope,orderProductReview}=load('src/lib/ads/listing-scope.ts')
    const {profitCoverage}=load('src/lib/ads/profit-coverage.ts')
    console.log(await profitCoverage(db,key.marketplaceId,sellerId,liveRows))
    const match=rows=>listingScope(key.marketplaceId,listings,rows).counts
    if(process.argv.includes('--order-sample')){
      if(!a.platformAccountId||credentials.sellerId!==sellerId)throw Error('unverified owner')
      const orders=await db.platformOrder.findMany({where:{...key,status:'SHIPPED',platformType:'AMAZON',
        sellerId,platformAccountId:a.platformAccountId,
        platformAccount:{accountId:key.marketplaceId,shopId:sellerId,isActive:true,isTest:false,platformType:'AMAZON'}},
        select:{platformOrderId:true,platformAccountId:true,items:true,profitDetails:{where:{calculation:{status:'COMPLETED'}},select:{sku:true,platformAccountId:true,platformType:true}}},
        orderBy:[{orderedAt:{sort:'desc',nulls:'last'}},{id:'desc'}],take:100})
      for(const order of orders)for(const detail of order.profitDetails)
        if(detail.platformType!=='AMAZON')detail.platformAccountId=null
      const review=()=>orderProductReview(listingScope(key.marketplaceId,listings,liveRows),liveRows,orders)
      console.log({before:review()})
      let fetched=0,failed=0
      for(const row of orders){
        if(!Array.isArray(row.items)||row.items.length)continue
        if(fetched+failed)await new Promise(resolve=>setTimeout(resolve,2100))
        try{
          const detail=await adapter.fetchOrderDetail(row.platformOrderId,config)
          row.items=detail.items
          fetched++
        }catch{if(++failed>=2)break}
      }
      console.log({fetched,failed,inMemory:review()})
    }
    console.log({sellerScopedRequest:true,listings:listings.length,fba:match(liveRows),local:match(local)})
    return
  }
  if(process.argv.includes('--keyword-check')){
    const session=await live.usSession(a)
    for(const negative of ['campaignNegativeKeywords','negativeKeywords','keywords']){
      const index=await live.keywordIndex(session,a.externalId,async(url,options)=>{
        const res=await fetch(url,options)
        console.log(negative,res.status)
        return res
      },negative)
      console.log('indexed',index.index.size,index.loaded,index.more)
    }
    return
  }
  if(process.argv.includes('--scope')){
    const {sellerId}=await live.usSession(a)
    const where={platformCode:'amazon',marketplaceId:'ATVPDKIKX0DER'}
    const config=await db.platformSyncConfig.findUnique({where:{platformCode_marketplaceId:where},select:{enabled:true,credentials:true}})
    const creds=config?.enabled?load('src/lib/crypto-utils.ts').decryptCredentials(config.credentials):{}
    const rows=await db.platformOrder.findMany({where,select:{platformType:true,platformAccountId:true,items:true,sellerId:true,platformAccount:{select:{accountId:true,platformType:true,shopId:true,isActive:true,isTest:true}}},take:1000,orderBy:[{orderedAt:'desc'},{id:'desc'}]})
    const summary=require('./ads-order-scope.cjs').orderScope(rows,a.platformAccountId,sellerId,creds.sellerId,where.marketplaceId)
    console.log({adsSellerKnown:!!sellerId,orderSellerConfigured:!!creds.sellerId,ordersWithSeller:rows.filter(r=>r.sellerId).length,
      sitePlaceholder:rows.filter(r=>r.platformAccount?.shopId===where.marketplaceId).length,
      sameShopAsAds:rows.filter(r=>sellerId&&r.platformAccount?.shopId===sellerId).length,
      ordersWithShopId:rows.filter(r=>r.platformAccount?.shopId).length,...summary})
    return
  }
  // 仅输出报告状态和数量，签名链接与原始数据不落盘。
  if(process.argv.includes('--report')){
    const {readSearchReport,reportWindow}=load('src/lib/ads/live-report.ts')
    // 当前用户私有临时目录只缓存任务号，按客户端、美站账户和报告期间分开。
    const path=require('node:path'),os=require('node:os'),crypto=require('node:crypto')
    const now=new Date()
    const scopeFor=period=>crypto.createHash('sha256').update(JSON.stringify([a.clientId,a.externalId,period])).digest('hex')
    const dir=path.join(os.tmpdir(),'trade-erp-report-'+process.getuid())
    fs.mkdirSync(dir,{recursive:true,mode:0o700})
    const stat=fs.lstatSync(dir)
    if(!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&0o077))throw Error()
    // 仅恢复模式优先续查上个美西日尚未完成的窗口。
    const recent=process.argv.includes("--recent")
    const previous=reportWindow(now,true,recent)
    let period=process.argv.includes('--resume-only')&&fs.existsSync(path.join(dir,scopeFor(previous)))?previous:reportWindow(now,false,recent)
    const oldWindow=process.argv.indexOf('--resume-window')
    if(oldWindow!==-1){
      const startDate=process.argv[oldWindow+1]
      if(!process.argv.includes('--resume-only')||!/^\d{4}-\d{2}-\d{2}$/.test(startDate)||
        !Number.isFinite(Date.parse(startDate))||new Date(startDate).toISOString().slice(0,10)!==startDate||
        startDate>=previous.startDate)throw new AdsReadError('仅可指定已过自动续查期的原报告起始日')
      period={startDate,endDate:new Date(Date.parse(startDate)+6*86400000).toISOString().slice(0,10)}
    }
    if(process.argv.includes('--yesterday')){
      if(oldWindow!==-1||recent)throw new AdsReadError('单日报告不能与其他期间混用')
      const {endDate}=reportWindow(now,false,true)
      period={startDate:endDate,endDate}
    }
    const scope=scopeFor(period)
    const file=path.join(dir,scope)
    const cursor={scope,save:async id=>{
      const tmp=path.join(dir,crypto.randomUUID())
      fs.writeFileSync(tmp,id,{flag:'wx',mode:0o600})
      fs.renameSync(tmp,file)
    },clear:async()=>fs.rmSync(file,{force:true})}
    if(fs.existsSync(file)){
      const info=fs.lstatSync(file)
      if(!info.isFile()||info.size!==36||info.uid!==process.getuid()||(info.mode&0o077))throw Error()
      cursor.resumeId=fs.readFileSync(file,'utf8')
    }
    if(process.argv.includes('--resume-only')&&!cursor.resumeId)throw new AdsReadError('没有当前窗口断点')
    const checkedFetch=async(url,options)=>{
      if(process.argv.includes('--resume-only')&&options.method==='POST'&&new URL(url).pathname==='/reporting/reports')
        throw new AdsReadError('仅允许轮询已有报表')
      const response=await fetch(url,options)
      if(new URL(url).hostname==='advertising-api.amazon.com'&&new URL(url).pathname.startsWith('/reporting/reports')){
        if(response.ok){
          const meta=await response.clone().json().catch(()=>null)
          if(typeof meta?.reportId==='string'&&load('src/lib/ads/live-report.ts').platformReportId.test(meta.reportId))
            console.log({suffix:meta.reportId.slice(-6),createdAt:Number.isFinite(Date.parse(meta.createdAt))?new Date(meta.createdAt).toISOString():null})
        }
        console.log(options.method==='GET'?'poll':response.status===425?'duplicate':'request',response.status)
      }
      return response
    }
    const checkArchive=async(_,rows)=>{
      if(!rows.length){console.log({empty:true});return}
      const {reportVersion,verifiedArchiveRows}=load('src/lib/ads/report-archive.ts')
      const descriptor={accountId:a.id,profileId:a.externalId,...period}
      const id=reportVersion(descriptor,rows)
      const where={adAccountId:a.id,reportType:'SEARCH_TERM',source:'API',startDate:new Date(period.startDate),endDate:new Date(period.endDate)}
      const versions=await db.adReport.count({where})
      const saved=await db.adReport.findFirst({where:{...where,id},select:{rawRows:true,rowCount:true,consistencyCheck:true}})
      if(saved&&verifiedArchiveRows(id,descriptor,saved.rawRows,saved.consistencyCheck).length!==saved.rowCount)throw Error()
      console.log({versions,exact:!!saved,orderInsensitive:id===reportVersion(descriptor,[...rows].reverse())})
    }
    for(let i=0;i<(process.argv.includes('--brief')?2:10);i++){
      const r=await readSearchReport(a,checkedFetch,period,checkArchive,cursor)
      console.log(r.status,r.startDate,r.endDate,...(r.status==='ready'?[r.rowCount,r.items.length,r.sources.length,r.sources.flatMap(s=>s.items).filter(i=>i.keywordState).length]:[r.state,{ageMinutes:r.ageMinutes,retrySeconds:r.retrySeconds}]))
      if(r.status==='ready'){await cursor.clear();return}
      if(process.argv.includes('--resume-only'))return
      if(i===1&&process.argv.includes('--brief'))return
      await new Promise(resolve=>setTimeout(resolve,20000))
    }
    throw new AdsReadError('平台仍在生成报表')
  }
  const {metrics,at,campaigns,unlinkedGroups,missingParents,detached,linkedKeywords,keywordIssues,linkedTargets,targetIssues}=await readUSAds(a,async(url,options)=>{
    const response=await fetch(url,options)
    if(url.endsWith('/sp/campaigns/list')&&JSON.parse(options.body).campaignIdFilter){
      const raw=await response.clone().json().catch(()=>null)
      console.log({parentLookup:response.status,returned:raw?.campaigns?.length})
      if(process.argv.includes('--parent-check')&&response.ok){
        const {campaignIdFilter}=JSON.parse(options.body)
        const check=await fetch(url,{...options,body:JSON.stringify({campaignIdFilter,maxResults:100})})
        const rows=(await check.json().catch(()=>null))?.campaigns
        console.log({parentCount:campaignIdFilter.include.length,unfilteredStatus:check.status,
          returned:rows?.length,archived:rows?.filter(r=>r.state==='ARCHIVED').length,
          enabled:rows?.filter(r=>r.state==='ENABLED').length,paused:rows?.filter(r=>r.state==='PAUSED').length})
      }
    }
    return response
  })
  const {keywordTrial,targetTrial}=load('src/lib/ads/campaign-budget.ts')
  const {targetLabel}=load('src/lib/ads/target-labels.ts')
  const trialEligible=linkedTargets.filter(r=>targetTrial(r,targetLabel(r.expression),'0','99999999').cents!==null)
  console.log({eligibleTargets:trialEligible.length,eligibleAutomatic:trialEligible.filter(r=>r.kind==='自动').length})
  const byMatch=['精准','词组','广泛'].map(match=>{
    const rows=linkedKeywords.filter(k=>k.match===match)
    return {match,count:rows.length,eligible:rows.filter(k=>keywordTrial(k,'0','99999999').cents!==null).length}
  })
  const types=new Map()
  for(const row of linkedTargets){
    const code=row.expression.split(' ')[0]
    const key=/^[A-Z]{2,20}_[A-Z_]{2,60}$/.test(code)?code:'other'
    types.set(key,(types.get(key)||0)+1)
  }
  console.log({targetTypes:Object.fromEntries(types)})
  console.log({byMatch,targetIssues,linkedTargets:linkedTargets.length,automatic:linkedTargets.filter(t=>t.kind==='自动').length,manual:linkedTargets.filter(t=>t.kind==='手动').length})
  console.log({keywordIssues,detachedKeywords:detached.reduce((n,g)=>n+g.keywordCount,0),linkedKeywords:linkedKeywords.length,unlinkedGroups,missingParents,archivedParentGroups:detached.filter(g=>g.archived).length,linkedGroups:campaigns.reduce((n,r)=>n+r.groups.length,0),campaignRows:campaigns.length,verifiedIds:campaigns.filter(row=>!!row.campaignId).length})
  console.log('US profile verified',at,'campaigns/groups/keywords/targets',metrics)
  if(metrics.some(m=>m.status!==200))process.exitCode=1
}
run().catch(e=>{console.error(e instanceof AdsReadError?e.message:'read failed: '+e.name);process.exitCode=1}).finally(()=>db.$disconnect())
