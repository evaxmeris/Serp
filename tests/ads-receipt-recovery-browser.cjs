const {chromium}=require('playwright'),assert=require('node:assert')
;(async()=>{
 const b=await chromium.launch()
 try{
 const p=await b.newPage()
 p.setDefaultTimeout(6000)
 p.on('pageerror',e=>console.log(e.message.slice(0,100)))
 await p.clock.install()
 let riskWrites=0,riskReads=0,slowReads=0
 let releaseReview
 const heldReview=new Promise(resolve=>{releaseReview=resolve})
 let reviewArrived
 const submittedReview=new Promise(resolve=>{reviewArrived=resolve})
 let loseAddRead=false,personalAdds=0
 let personalTasks=[],personalWrites=0,reverseTasks=[],batchSizes=[]
 let moveDaily=false,denyBaseline=false,orderStatus=403,liveCalls=0,stockDenied=false
 let accountVersion='2026-12-18T00:00:00.000Z'
 let requestedVersion
 let mismatch=false
 let twoAccounts=false,many=false,displaced=false
 let rejectRevision=false,arrived=false,changed=false,saved=false,attempts=0,checks=0,cross=false,searched=false
 await p.route('**/*',r=>{
 const u=new URL(r.request().url())
 if(u.hostname!=='localhost')return r.abort()
 if(u.pathname.startsWith('/_next/static/'))return r.fulfill({path:process.cwd()+'/.next/'+u.pathname.slice(7)})
 if(u.pathname==='/ads/optimization')return r.fulfill({path:process.cwd()+'/.next/server/app/ads/optimization.html'})
 if(!u.pathname.startsWith('/api/'))return r.abort()
 if(u.pathname.endsWith('/accounts'))return r.fulfill({json:{success:true,data:{items:[{id:'a',name:'Demo',accountVersion,marketplace:{code:'US',currency:'USD',name:'US'}},...(twoAccounts?[{id:'b',name:'Second',marketplace:{code:'US',currency:'USD',name:'US'}}]:[])]}}})
 if(u.pathname.endsWith('/inventory'))requestedVersion=u.searchParams.get('accountVersion')
 if(u.pathname.endsWith('/inventory')&&orderStatus!==200)return r.fulfill({status:orderStatus,json:{}})
 if(u.pathname.endsWith('/inventory'))return r.fulfill({json:{orderWindow:{startDate:'2026-12-09',endDate:'2026-12-15',shipped:27,sampled:17}}})
 const reportScope={accountId:u.searchParams.get('accountId'),source:'API',reportType:'SEARCH_TERM'}
 if(u.pathname.endsWith('/reports')&&u.searchParams.get('reportId')==='fixture'){
   assert.equal(u.searchParams.get('accountId'),'a')
   assert.equal(u.searchParams.get('source'),'API')
   return r.fulfill({json:{success:true,data:{items:[{...reportScope,id:'fixture',source:'API',accountId:'a',originalName:'test'}]}}})
 }
 if(displaced&&u.pathname.endsWith('/reports'))return r.fulfill({json:{success:true,data:{items:[{...reportScope,id:'new',source:'API',originalName:'latest',createdAt:new Date().toISOString()}]}}})
 if(u.pathname.endsWith('/reports')&&u.searchParams.get('page')==='2')return r.fulfill({json:{success:true,data:{pagination:{page:2,totalPages:2,limit:100,total:101},items:[{...reportScope,id:'older',originalName:'older',createdAt:new Date().toISOString()}]}}})
 if(u.pathname.endsWith('/reports'))return r.fulfill({json:{success:true,data:{pagination:{page:1,totalPages:2,limit:100,total:101},items:[...(arrived?[{...reportScope,id:'new',originalName:'latest',createdAt:new Date().toISOString()}]:[]),{...reportScope,id:'blocked',binding:'mismatch',source:'API',originalName:'old',createdAt:new Date().toISOString()},{...reportScope,id:'fixture',binding:mismatch?'mismatch':'matched',originalName:'test',createdAt:new Date().toISOString()}]}}})
 if(u.pathname.endsWith('/term-receipts')){
   const body=r.request().postDataJSON()
   if(body.reportId==='sp_'+'e'.repeat(64)){
     assert.equal(body.group,12)
     assert.equal(body.query,'=shared-1')
     assert.equal(body.exact,true)
     assert.equal(body.action,'READ')
     return r.fulfill({status:422,json:{}})
   }
   if(body.action==='RECORD'&&body.entries[0].row===987){
     riskWrites++
     assert.equal(body.entries.length,1)
     return r.fulfill({json:{data:{created:1,total:1}}})
   }
   if(body.action==='READ'&&body.query==='slow-read'){
     if(++slowReads===1)return
     return r.fulfill({json:{data:{page:1,total:0,items:[],counts:{all:0},summary:{orders:0,clicks:0,spend:0,sales:0,acos:null}}}})
   }
   if(body.action==='READ'&&body.query==='risk-check'){
     if(riskWrites){
       if(riskReads<3)assert.equal(body.filter,'crossGroup')
       assert.equal(body.page,1)
       if(++riskReads===1)return r.fulfill({status:503,json:{}})
       if(riskReads===2)return r.fulfill({status:403,json:{}})
     }
     return r.fulfill({json:{data:{sourceVersion:(riskWrites?'e':'f').repeat(64),page:1,total:1,
       counts:{all:1,pending:riskWrites?0:1,recorded:riskWrites,failed:0,resolved:0,different:0,unrated:0,crossGroup:1},
       items:[{row:987,term:'risk-check',ordinal:1,lines:1,clicks:2,orders:0,spend:1,sales:0,acos:null,otherGroupConverted:true,
         receipt:riskWrites?{decision:'继续观察',outcome:'保留观察'}:null}],
       summary:{orders:0,clicks:2,spend:1,sales:0,acos:null}}}})
   }
   if(body.action==='EXPORT'){
     assert.equal(body.query,'review example')
     assert.equal(body.filter,'different')
     assert.equal(body.sort,'点击降序')
     assert.equal(body.version,'a'.repeat(64))
     return r.fulfill({contentType:'text/csv; charset=utf-8',body:'demo,receipt'})
   }
   if(body.action==='VERIFY'){
     checks++
     assert.equal(body.operation,'RECORD')
     assert.equal(body.confirm,undefined)
     assert.equal(body.entries[0].row,0)
     assert.deepEqual(body.entries[0].criteria,{target:30,minimum:3,confirmed:true})
     return r.fulfill({json:{data:{verified:1}}})
   }
   if(body.action==='RECORD'){
     assert.equal(body.sourceVersion,(!rejectRevision&&attempts===0?'e':'f').repeat(64))
     if(rejectRevision)return r.fulfill({status:412,json:{}})
     attempts++
     assert.equal(body.confirm,true)
     assert.equal(body.entries.length,1)
     saved=true
     if(process.env.TEST_BAD_RECEIPT==='1')return r.fulfill({json:{data:{created:2,total:1}}})
     return r.abort()
   }
   if(body.query==='duplicate'){
     const items=[1,2].map(i=>({ordinal:i,otherGroupConverted:i===1,termSources:2,orderedSources:1,sourceName:'Demo',source:'test'+i,row:i,term:i===1?'demo':'DEMO',
       lines:1,clicks:4,orders:i-1,spend:i,sales:i===1?0:10,acos:i===1?null:20,receipt:null}))
     const counts={all:2,pending:2,recorded:0,failed:0,resolved:0,different:0,unrated:0,crossGroup:1}
     if(body.filter==='crossGroup')return r.fulfill({json:{data:{items:[{...items[0],termSources:1,orderedSources:0}],counts,total:1,page:1,
       summary:{conflictCount:1,conflictSpend:1,distinctTerms:1,zeroOrderCount:1,zeroOrderSpend:1,spend:1,sales:0,orders:0,clicks:4,acos:null}}}})
     return r.fulfill({json:{data:{items,total:2,page:1,summary:{conflictCount:1,conflictSpend:1,distinctTerms:1,zeroOrderCount:1,zeroOrderSpend:1,spend:3,sales:10,orders:1,clicks:8,acos:30},
       backlog:{pending:{spend:3,zeroOrderSpend:1},failed:{spend:0,zeroOrderSpend:0}},counts}}})
   }
   if(body.query){
     assert.equal(body.query,'review example')
     assert.equal(body.page,1)
     searched=true
   }
   if(body.decision&&body.outcome){
     assert.equal(body.decision,'拟否定')
     assert.equal(body.outcome,'人工已处理')
     assert.equal(body.filter,'different')
     assert.equal(body.sort,'点击降序')
     assert.equal(body.page,1)
     cross=true
   }
   if(body.filter==='different')return r.fulfill({json:{data:{context:{otherVersions:2,from:'2026-10-01',to:'2026-10-07',account:'Demo',report:'sp_fixture'},version:'a'.repeat(64),page:1,total:1,
     counts:{all:2,recorded:2,pending:0,failed:0,resolved:0,different:1,unrated:0},
     differenceReasons:[{label:'达到目标，仍拟否定',count:1}],summary:{spend:1,clicks:5,orders:1,sales:5,acos:20},
     items:[{row:2,term:'review example',source:'demo',lines:1,clicks:5,orders:1,sales:5,spend:1,acos:20,
       receipt:{decision:'拟否定',outcome:'人工已处理',basis:{target:30,minimum:3,status:'达标候选',version:1,hint:'测试',difference:'达到目标，仍拟否定'}}}]}}})
   return r.fulfill({json:{data:{sourceVersion:(rejectRevision||saved?'e':'f').repeat(64),version:(changed?'b':'a').repeat(64),sources:[1,2].map(ordinal=>({ordinal,name:'Demo'})),page:1,summary:{spend:2,sales:8,orders:2,clicks:4,acos:25},counts:{different:1,unrated:0,all:2,pending:saved?0:1,recorded:saved?1:0,failed:0},items:body.filter==='failed'?[]:[{ordinal:body.group??1,term:'receipt demo',lines:2,orders:2,impressions:20,clicks:4,spend:2,sales:8,acos:25,source:'abc',row:0,receipt:saved?{basis:{target:30,minimum:3,status:'达标候选',version:1,hint:'登记时的建议',difference:null},decision:'继续观察',outcome:'保留观察'}:null}],total:1}}})
 }
 if(u.pathname.endsWith('/day-tasks')){
   const body=r.request().postDataJSON()
   assert.equal(body.account,'a')
   if(body.digest==='ab'.repeat(32)){
     assert.equal(body.base,'ef'.repeat(32))
     if(body.action==='add'){
       batchSizes.push(body.terms.length)
       assert.ok(body.terms.length<=100)
       for(const term of body.terms){
         assert(!reverseTasks.some(t=>t.term===term))
         reverseTasks.push({term,task:'fixture batch',status:'DONE',id:reverseTasks.length.toString(16).padStart(64,'0'),revision:2})
       }
       if(batchSizes.length===1)return r.abort('failed')
     }else assert.equal(body.action,'list')
     return r.fulfill({json:{tasks:reverseTasks}})
   }
   assert.equal(body.digest,'ef'.repeat(32))
   assert.equal(body.base,'ab'.repeat(32))
   if(body.action==='add'){
     personalAdds++;loseAddRead=true
     assert.deepEqual(body.terms,['history-only'])
     personalTasks=[{term:'history-only',task:'核实归因',status:'TODO',id:'1'.repeat(64),revision:1}]
   }
   if(body.action==='review'){
     assert.equal(body.id,'1'.repeat(64))
     assert.equal(body.revision,1)
     assert.equal(body.outcome,'观察')
     personalTasks[0].status='ACTIVE'
     personalTasks[0].revision++
     personalWrites++
     reviewArrived()
     return heldReview.then(()=>r.abort('failed')).catch(()=>{})
   }
   if(loseAddRead&&body.action==='list'){loseAddRead=false;return r.abort('failed')}
   return r.fulfill({json:{tasks:personalTasks}})
 }
 if(u.pathname.endsWith('/terms')&&u.searchParams.has('day')){
   const day=u.searchParams.get('day')
   if(moveDaily)return r.fulfill({json:{day,page:1,more:true,versions:[{digest:'ef'.repeat(32),at:'2026-12-23T03:00:00Z',terms:1,rowCount:2}]}})
   return r.fulfill({json:{day,page:1,more:false,versions:day==='2026-12-22'?[{digest:'ab'.repeat(32),at:'2026-12-23T01:00:00Z',terms:101,rowCount:102},{digest:'ef'.repeat(32),at:'2026-12-23T00:00:00Z',terms:1,rowCount:2}]:[]}})
 }
 if(u.pathname.endsWith('/terms')&&u.searchParams.get('reportId')?.startsWith('spd_')){
   if(denyBaseline&&u.searchParams.get('reportId')==='spd_'+'ab'.repeat(32))return r.fulfill({status:403,json:{}})
   if(u.searchParams.get('reportId')==='spd_'+'ef'.repeat(32))return r.fulfill({json:{day:'2026-12-22',digest:'ef'.repeat(32),archivedAt:'2026-12-23T00:00:00Z',items:[{term:'history-only',clicks:2,spend:1,sales:20,impressions:10,orders:1}]}})
   if(u.searchParams.get('reportId')!=='spd_'+'ab'.repeat(32))return r.fulfill({status:404,json:{}})
   return r.fulfill({json:{day:'2026-12-22',digest:'ab'.repeat(32),archivedAt:'2026-12-23T01:00:00Z',items:[{term:'history-only',clicks:2,spend:1,sales:0,impressions:10,orders:0},...Array.from({length:100},(_,i)=>({term:'past-'+i,clicks:1,spend:1,sales:0}))]}})
 }
 if(u.pathname.endsWith('/live')){
   if(r.request().postDataJSON()?.action==='verifyExport')return r.fulfill({json:{verified:true}})
   if(r.request().postDataJSON()?.action==='promotedStock')return stockDenied?r.fulfill({status:stockDenied,json:{}}):r.fulfill({json:{stock:['可售 0 件 · 同步 2026-12-24T00:00:00Z']}})
   liveCalls++
   const items=[{term:'alpha',clicks:20,impressions:100,orders:1,spend:10,sales:50,acos:20,roas:5,cpc:.5,rows:1},
     {term:'beta',clicks:20,impressions:100,orders:0,spend:10,sales:0,acos:null,roas:0,cpc:.5,rows:1}]
   if(many){
     const sources=Array.from({length:13},(_,i)=>({ordinal:i+1,label:i===12?'exclude':'=group-'+(i+1),
       items:[{...items[0],term:i===11?'TERM0':'term'+i,spend:i+1,sales:i===0?10:0,orders:i===0?1:i===1?undefined:0}]}))
     for(const i of [0,11])for(let n=0;n<11;n++)sources[i].items.push({
       ...items[1],term:'=shared-'+n,clicks:0,orders:0,spend:0,sales:0,keywordState:'精准暂停'
     })
     return r.fulfill({json:{status:'ready',startDate:'2026-12-09',endDate:'2026-12-15',rowCount:35,version:'sp_'+'e'.repeat(64),
       exportScope:'fixture',sources,items:sources.flatMap(g=>g.items)}})
   }
   return r.fulfill({json:{status:'ready',startDate:'2026-12-09',endDate:'2026-12-15',rowCount:2,checked:['活动否定词读取 1 条'],
     dayDigest:'ab'.repeat(32),accountScope:'missing',stockScope:'fixture',sources:[{ordinal:1,label:'Campaign / Group',products:[{sku:'fixture-product',asin:'B000000001',state:'ENABLED'}],items:[{...items[0],keywordState:'活动否定精准启用'}]},
       {ordinal:2,label:'Campaign / Other',items:[items[1]]}],items}})
 }
 return r.fulfill({json:{success:true,data:{items:[],pagination:{totalPages:1}}}})
 })
 await p.addInitScript(()=>localStorage.setItem('user',JSON.stringify({name:'Test',role:'admin',permissions:['*']})))
 await p.goto('http://localhost/ads/optimization',{waitUntil:'domcontentloaded'})
 await p.getByLabel('在线搜索词报告期间').selectOption('mature')
 await p.getByText('读取平台搜索词报告').click()
 await p.getByText(/缺少数据不能按零订单计算/).waitFor()
 const initialLiveCalls=liveCalls
 for(const headers of [false,true]){
   await p.evaluate(headers=>{
     const original=window.fetch,timeout=AbortSignal.timeout
     AbortSignal.timeout=ms=>timeout(ms===15000?100:ms)
     window.fetch=(url,init)=>{
       if(!String(url).includes('/ads/inventory?'))return original(url,init)
       window.fetch=original
       AbortSignal.timeout=timeout
       const pending=()=>new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true}))
       return headers?Promise.resolve({ok:true,status:200,json:pending}):pending()
     }
   },headers)
   await p.getByText('仅重试本地订单核对').click()
   await p.getByText(/本地订单核对超时/).waitFor()
   assert.equal(liveCalls,initialLiveCalls)
 }
 for(const [status,message] of [[503,/本地订单查询失败/],[409,/账户或查询期间已变化/],[401,/ERP 登录已失效/],[200,/同期店铺已发货 27 单/]]){
   orderStatus=status
   await p.getByText('仅重试本地订单核对').click()
   await p.getByText(message).waitFor()
   assert.equal(liveCalls,initialLiveCalls)
   assert.equal(requestedVersion,accountVersion)
 }
 orderStatus=404
 await p.getByText('刷新同期店铺订单').click()
 await p.getByText(/缺少数据不能按零订单计算/).waitFor()
 assert.equal(await p.getByText(/同期店铺已发货 27 单/).count(),0)
 orderStatus=200
 await p.getByText('仅重试本地订单核对').click()
 await p.getByText(/同期店铺已发货 27 单/).waitFor()
 assert.equal(liveCalls,initialLiveCalls)
 console.log('PASS retrying unavailable order coverage never requests another ad report')
 const ops=p.getByRole('region',{name:'搜索词运营待办'})
 await p.getByText(/此账户尚未登记到权限目录/).waitFor()
 await ops.getByLabel('运营目标 ACoS %').fill('25')
 await ops.getByRole('button',{name:/排查否定冲突/}).click()
 await ops.getByLabel(/跨页勾选全部匹配待办/).check()
 let staleDownloads=0
 const staleDownload=()=>staleDownloads++
 p.on('download',staleDownload)
 await p.route('**/ads/inventory?*',r=>r.fulfill({json:{orderWindow:{
   startDate:'2026-12-09',endDate:'2026-12-15',shipped:28,sampled:18
 }}}),{times:1})
 await ops.getByText('导出运营待办（1）').click()
 await ops.getByText(/同期订单样本或查看权限已变化/).waitFor()
 await p.getByText(/同期店铺已发货 28 单/).waitFor()
 orderStatus=403
 await ops.getByText('导出运营待办（1）').click()
 await ops.getByText(/同期订单样本或查看权限已变化/).waitFor()
 assert.equal(await p.getByText(/同期店铺已发货 27 单/).count(),0)
 orderStatus=200
 await p.getByText('仅重试本地订单核对').click()
 await p.getByText(/同期店铺已发货 27 单/).waitFor()
 const sequence=[]
 const traceRead=req=>{
   const url=new URL(req.url())
   if(url.pathname.endsWith('/ads/inventory'))sequence.push('orders')
   if(url.pathname.endsWith('/ads/live'))sequence.push(req.postDataJSON().action)
 }
 p.on('request',traceRead)
 const expireAfterOrders=r=>r.request().postDataJSON()?.action==='verifyExport'
   ?r.fulfill({status:409,json:{code:'REPORT_WINDOW_EXPIRED'}}):r.fallback()
 await p.route('**/ads/live',expireAfterOrders)
 await ops.getByText('导出运营待办（1）').click()
 await ops.getByText(/美西日期已变化，已停止导出/).waitFor()
 await ops.getByText('导出运营待办（0）').waitFor()
 p.off('request',traceRead)
 await p.unroute('**/ads/live',expireAfterOrders)
 assert.deepEqual(sequence.slice(-3),['promotedStock','orders','verifyExport'])
 await ops.getByLabel(/跨页勾选全部匹配待办/).check()
 assert.equal(staleDownloads,0)
 p.off('download',staleDownload)
 assert.equal(liveCalls,initialLiveCalls)
 const [taskFile]=await Promise.all([p.waitForEvent('download'),ops.getByText('导出运营待办（1）').click()])
 const taskCsv=require('node:fs').readFileSync(await taskFile.path(),'utf8')
 const detail=require('papaparse').parse(taskCsv,{header:true,skipEmptyLines:true})
 assert.deepEqual(detail.errors,[])
 assert.deepEqual(detail.data.map(r=>[r['花费 USD'],r['销售 USD'],r['7 天订单']]),[['10','50','1']])
 await ops.getByText(/文件明细 1 项 · 花费 .10.00 · 7 天销售 .50.00.*7 天订单 1/).waitFor()
 assert.match(taskCsv,/Campaign \/ Group/)
 assert.doesNotMatch(taskCsv,/Campaign \/ Other/)
 assert.match(taskCsv,/店铺样本核查事项/)
 assert.match(taskCsv,/ERP 同期已发货 27 单，全店最近百单中有 17 单落在同期，期间利润样本未核实/)
 assert.match(taskCsv,/fixture-product/)
 assert.ok(taskCsv.includes('ab'.repeat(32)))
 assert.match(taskCsv,/同账户同期间同版本按组序号与搜索词去重/)
 await p.getByText('按运营待办版本核对单日归档').click()
 await p.getByLabel('美西归档日期').fill('2026-12-22')
 await p.getByRole('button',{name:/查看版本 ababab/}).click()
 await p.getByText('history-only').waitFor()
 await p.getByLabel('跨页勾选全部匹配归档词').check()
 await p.getByText('导出单日复核清单（101）').waitFor()
 await p.getByText('下一页归档搜索词').click()
 assert(await p.getByLabel('勾选归档词 past-49').isChecked())
 await p.getByText('past-49',{exact:true}).waitFor()
 async function recheckDay(){
   await p.evaluate(()=>{
     const original=window.fetch
     window.fetch=(url,options)=>{
       if(!String(url).includes('reportId=spd_'))return original(url,options)
       window.fetch=original
       return new Promise(resolve=>{window.resumeDay=()=>resolve(original(url,options))})
     }
   })
   await p.getByText('核对单日版本',{exact:true}).click()
   await p.getByText('正在核验账户和归档…').waitFor()
   assert.equal(await p.getByLabel('跨页勾选全部匹配归档词').count(),0)
   assert.equal(await p.getByLabel('同日版本对账').count(),0)
   await p.evaluate(()=>{window.resumeDay();delete window.resumeDay})
 }
 await recheckDay()
 await p.getByText('导出单日复核清单（101）').waitFor()
 assert(await p.getByLabel('勾选归档词 past-49').isChecked())
 await p.getByLabel('筛选归档搜索词').fill('history-only')
 await p.getByText('history-only',{exact:true}).waitFor()
 assert(await p.getByText('导出单日复核清单（0）').isDisabled())
 await p.getByLabel('勾选归档词 history-only').check()
 const [dailyFile]=await Promise.all([p.waitForEvent('download'),p.getByText('导出单日复核清单（1）').click()])
 const dailyCsv=require('node:fs').readFileSync(await dailyFile.path(),'utf8')
 assert.match(dailyCsv,/来源明细版本.*人工决定.*执行回执/)
 assert.ok(dailyCsv.includes('ab'.repeat(32)))
 assert.match(dailyCsv,/history-only/)
 assert.doesNotMatch(dailyCsv,/past-49/)
 moveDaily=true
 await p.getByText('刷新单日版本列表').click()
 await p.getByText(/已隐藏明细，未自动切换版本/).waitFor()
 assert.equal(await p.getByText('history-only',{exact:true}).count(),0)
 denyBaseline=true
 await p.getByText('重新核验并打开原版本').click()
 await p.getByText(/无法核实该版本/).waitFor()
 assert.equal(await p.getByText('history-only',{exact:true}).count(),0)
 assert.equal(await p.getByText(/当前仍查看原快照/).count(),0)
 denyBaseline=false
 await p.getByText('重新核验并打开原版本').click()
 await p.getByText(/当前仍查看原快照/).waitFor()
 await p.getByText('导出单日复核清单（0）').waitFor()
 await p.getByText('下一页归档搜索词').waitFor()
 moveDaily=false
 await p.getByText('将所选版本设为对比基准').click()
 await p.getByRole('button',{name:/查看版本 efefef/}).click()
 const dayComparison=p.getByLabel('同日版本对账')
 await dayComparison.getByRole('cell',{name:'流量不变，转化增加'}).waitFor()
 await dayComparison.getByText('+20',{exact:true}).waitFor()
 await dayComparison.getByLabel('跨页选择全部匹配差异').check()
 await dayComparison.getByText('导出差异复核待办（101）').waitFor()
 const verifyPair=p.getByRole('button',{name:'重新核验两版归档'})
 const readsBeforeRetry=liveCalls
 await p.route('**/terms?*reportId=spd_'+'ab'.repeat(32),r=>r.fulfill({json:{
   day:'2026-12-21',digest:'ab'.repeat(32),archivedAt:'2026-12-23T01:00:00Z',items:[]
 }}),{times:1})
 await verifyPair.click()
 await p.getByText(/基准版本已无法核验/).waitFor()
 assert.equal(await dayComparison.count(),0)
 await verifyPair.click()
 await dayComparison.getByText('导出差异复核待办（0）').waitFor()
 await dayComparison.getByLabel('跨页选择全部匹配差异').check()
 denyBaseline=true
 await verifyPair.click()
 await p.getByText(/基准版本已无法核验/).waitFor()
 assert.equal(await dayComparison.count(),0)
 assert.equal(await p.getByLabel('单日来源明细版本').inputValue(),'ef'.repeat(32))
 denyBaseline=false
 await verifyPair.click()
 await dayComparison.getByText('导出差异复核待办（0）').waitFor()
 assert.equal(liveCalls,readsBeforeRetry)
 await dayComparison.getByLabel('跨页选择全部匹配差异').check()
 const swapDay=p.getByText('对调基准版和所选版')
 p.once('dialog',d=>d.dismiss())
 await swapDay.click()
 await dayComparison.getByText('导出差异复核待办（101）').waitFor()
 p.once('dialog',d=>d.accept())
 await swapDay.click()
 await dayComparison.getByText(/所选版归档较晚。归档时间/).waitFor()
 assert.equal(await p.getByLabel('单日来源明细版本').inputValue(),'ab'.repeat(32))
 assert(await dayComparison.getByText('导出差异复核待办（0）').isDisabled())
 await dayComparison.getByText('-20',{exact:true}).waitFor()
 await dayComparison.getByLabel('跨页选择全部匹配差异').check()
 const reverseDesk=dayComparison.getByLabel('我的广告差异复核')
 await reverseDesk.getByText('加入下一批（100）').click()
 await reverseDesk.getByText(/已登记 100 项 · 待加入 1 项/).waitFor()
 await reverseDesk.getByText(/未重复提交/).waitFor()
 assert.deepEqual(batchSizes,[100])
 await reverseDesk.getByText('加入下一批（1）').click()
 await reverseDesk.getByText(/已登记 101 项 · 待加入 0 项/).waitFor()
 await reverseDesk.getByText('本批未完成 0 项 · 已核对 101 / 101 项').waitFor()
 assert.deepEqual(batchSizes,[100,1])
 assert(await reverseDesk.getByText('加入下一批（0）').isDisabled())
 const registeredList=reverseDesk.getByLabel('已登记复核列表')
 await reverseDesk.getByLabel('个人复核状态').selectOption('DONE')
 await registeredList.evaluate(box=>{box.scrollTop=540;box.dispatchEvent(new Event('scroll'))})
 const verifyPosition=async()=>{
   await reverseDesk.getByText('本批匹配 101 / 101 项').waitFor()
   assert.equal(await reverseDesk.getByLabel('个人复核状态').inputValue(),'DONE')
   assert(Math.abs(await registeredList.evaluate(box=>box.scrollTop)-540)<2)
 }
 await Promise.all([p.waitForResponse(r=>r.url().includes('/day-tasks')),reverseDesk.getByText('刷新个人待办').click()])
 await verifyPosition()
 await recheckDay()
 await verifyPosition()
 const firstVisible=()=>registeredList.evaluate(box=>Array.from(box.children).find(row=>
   row.getBoundingClientRect().bottom>box.getBoundingClientRect().top)?.querySelector('b')?.textContent)
 const anchor=await firstVisible()
 assert.ok(anchor)
 reverseTasks.unshift(reverseTasks.pop())
 await Promise.all([p.waitForResponse(r=>r.url().includes('/day-tasks')),reverseDesk.getByText('刷新个人待办').click()])
 await reverseDesk.getByText('本批匹配 101 / 101 项').waitFor()
 assert.equal(await firstVisible(),anchor)
 await reverseDesk.getByLabel('搜索已登记复核词').fill(' PAST-99 ')
 await reverseDesk.getByText('本批匹配 1 / 101 项').waitFor()
 await reverseDesk.getByLabel('个人复核状态').selectOption('TODO')
 await reverseDesk.getByText('本批匹配 0 / 101 项').waitFor()
 assert(await reverseDesk.getByText('加入下一批（0）').isDisabled())
 await reverseDesk.getByText('清除个人待办筛选').click()
 await reverseDesk.getByText('本批匹配 101 / 101 项').waitFor()
 p.once('dialog',d=>d.accept())
 await swapDay.click()
 await dayComparison.getByText(/所选版归档较早。归档时间/).waitFor()
 assert.equal(await p.getByLabel('单日来源明细版本').inputValue(),'ef'.repeat(32))
 assert(await dayComparison.getByText('导出差异复核待办（0）').isDisabled())
 await dayComparison.getByLabel('跨页选择全部匹配差异').check()
 await dayComparison.getByText('下一页差异').click()
 await dayComparison.getByText('2 / 5').waitFor()
 await recheckDay()
 await dayComparison.getByText('2 / 5').waitFor()
 await dayComparison.getByText('导出差异复核待办（101）').waitFor()
 await dayComparison.getByLabel('差异类型').selectOption('流量不变，转化增加')
 assert.equal(await dayComparison.locator('tbody tr').count(),1)
 assert.equal(await dayComparison.getByText('下一页差异').count(),0)
 await dayComparison.getByText('20',{exact:true}).waitFor()
 assert.ok(await dayComparison.getByText('导出差异复核待办（0）').isDisabled())
 await dayComparison.getByLabel('跨页选择全部匹配差异').check()
 const [deltaFile]=await Promise.all([p.waitForEvent('download'),dayComparison.getByText('导出差异复核待办（1）').click()])
 const deltaText=require('node:fs').readFileSync(await deltaFile.path(),'utf8')
 assert.ok(deltaText.includes('ab'.repeat(32))&&deltaText.includes('ef'.repeat(32)))
 assert.match(deltaText,/所选版减基准版.*所选版归档较早/)
 assert.doesNotMatch(deltaText,/复核补记转化/)
 await dayComparison.getByText(/所选版归档较早。归档时间/).waitFor()
 assert.doesNotMatch(deltaText,/past-49/)
 const personal=dayComparison.getByLabel('我的广告差异复核')
 await personal.getByText('加入我的工作台（1）').click()
 await personal.getByText(/原批次回读中断/).waitFor()
 await verifyPair.click()
 await personal.getByText(/归档复核已恢复/).waitFor()
 assert.equal(personalAdds,1)
 await p.route('**/ads/day-tasks',r=>r.fulfill({json:{tasks:[]}}),{times:1})
 await personal.getByText('重新读取原批次').click()
 await personal.getByText(/原批次未查到登记的搜索词（1）/).click()
 await personal.getByText('history-only',{exact:true}).waitFor()
 assert.equal(personalAdds,1)
 await personal.getByText('刷新个人待办').click()
 await personal.getByText('待核对',{exact:true}).waitFor()
 assert.equal(await personal.getByText(/原批次未查到登记/).count(),0)

 assert.equal(personalAdds,1)
 await personal.getByText('待核对',{exact:true}).waitFor()
 await personal.getByText('观察',{exact:true}).click()
 await submittedReview
 await verifyPair.click()
 await personal.getByText(/归档复核已恢复/).waitFor()
 releaseReview()
 await personal.getByText('重新读取原批次').click()
 await personal.getByText('观察中',{exact:true}).waitFor()
 assert(await personal.getByRole('button',{name:'观察',exact:true}).isDisabled())
 assert.equal(await personal.getByRole('button',{name:'观察',exact:true}).getAttribute('aria-pressed'),'true')
 assert(await personal.getByRole('button',{name:'需复查',exact:true}).isEnabled())
 await personal.getByText(/原批次已回读，符合预期 1 项，需核对 0 项。未重复提交/).waitFor()
 assert.equal(personalWrites,1)
 denyBaseline=true
 await dayComparison.getByText('导出差异复核待办（1）').click()
 await p.getByText(/已取消导出并清除旧结果/).waitFor()
 assert.equal(await dayComparison.count(),0)
 assert.equal(await p.getByText('history-only').count(),0)
 denyBaseline=false
 await p.getByLabel('美西归档日期').fill('2026-12-21')
 assert.equal(await dayComparison.count(),0)
 await p.getByText(/该页未找到已归档版本/).waitFor()
 assert.equal(await p.getByText('history-only').count(),0)
 await p.getByLabel('单日来源明细版本').fill('ab'.repeat(32))
 await p.getByText('核对单日版本',{exact:true}).click()
 await p.getByText('history-only').waitFor()
 await p.getByLabel('勾选归档词 history-only').check()
 denyBaseline=true
 await p.getByText('核对单日版本',{exact:true}).click()
 await p.getByText(/无法核实该版本/).waitFor()
 assert.equal(await p.getByLabel('跨页勾选全部匹配归档词').count(),0)
 denyBaseline=false
 await p.getByText('核对单日版本',{exact:true}).click()
 await p.getByText('history-only').waitFor()
 assert.equal(await p.getByLabel('勾选归档词 history-only').isChecked(),false)
 assert(await p.getByText('导出单日复核清单（0）').isDisabled())
 await p.getByLabel('单日来源明细版本').fill('cd'.repeat(32))
 assert.equal(await p.getByText('history-only').count(),0)
 await p.getByText('核对单日版本',{exact:true}).click()
 await p.getByText(/无法核实该版本/).waitFor()
 await p.getByText('按运营待办版本核对单日归档').click()
 assert.match(taskCsv,/FBA 可售 0 件/)
 await ops.getByText('本组推广商品（1）').click()
 await ops.getByText(/启用 · fixture-product · B000000001/).waitFor()
 assert.match(taskCsv,/补查同店 FBA 快照/)
 stockDenied=503
 const hangOnce=(action,delay)=>p.evaluate(({action,delay})=>{
   const fetchBefore=window.fetch,timeoutBefore=AbortSignal.timeout
   AbortSignal.timeout=ms=>timeoutBefore(ms===delay?80:ms)
   window.fetch=(url,init)=>{
     if(String(url).endsWith('/ads/live')&&JSON.parse(init.body).action===action){
       window.fetch=fetchBefore
       AbortSignal.timeout=timeoutBefore
       return new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true}))
     }
     return fetchBefore(url,init)
   }
 },{action,delay})
 await hangOnce('verifyExport',10000)
 await ops.getByText('导出运营待办（1）').click()
 await ops.getByText(/报表权限核对超时/).waitFor()
 assert(await ops.getByText('导出运营待办（1）').isEnabled())
 const [redacted]=await Promise.all([p.waitForEvent('download'),ops.getByText('导出运营待办（1）').click()])
 const safeCsv=require('node:fs').readFileSync(await redacted.path(),'utf8')
 assert.doesNotMatch(safeCsv,/可售 0 件/)
 assert.match(safeCsv,/库存未核验/)
 await ops.getByText(/fixture-product.*库存未核验/).waitFor()
 let unexpected=0
 const unexpectedFile=()=>unexpected++
 p.on('download',unexpectedFile)
 await hangOnce('promotedStock',15000)
 await ops.getByText('导出运营待办（1）').click()
 await ops.getByText(/库存核对超时/).waitFor()
 stockDenied=false
 await ops.getByText('刷新推广商品库存').click()
 await ops.getByText(/fixture-product.*可售 0 件/).waitFor()
 assert.equal(liveCalls,initialLiveCalls)
 assert.equal(unexpected,0)
 stockDenied=503
 await p.route('**/ads/live',r=>r.request().postDataJSON()?.action==='verifyExport'
   ?r.fulfill({status:403,json:{}}):r.fallback(),{times:2})
 await ops.getByText('导出运营待办（1）').click()
 await ops.getByText(/未能确认报表权限/).waitFor()
 assert.ok(await ops.getByText('导出运营待办（0）').isDisabled())
 await ops.getByLabel('FBA 库存筛选').selectOption('未核实')
 await ops.getByRole('button',{name:/排查否定冲突/}).click()
 await ops.getByLabel(/跨页勾选全部匹配待办/).check()
 await ops.getByText('导出运营待办（1）').click()
 await ops.getByText(/库存重读失败/).waitFor()
 await ops.getByLabel('FBA 库存筛选').selectOption('')
 await ops.getByRole('button',{name:/排查否定冲突/}).click()
 await ops.getByLabel(/跨页勾选全部匹配待办/).check()
 for(const status of [401,403,409,200]){
   stockDenied=status
   if(status===200)await p.route('**/ads/live',r=>r.fulfill({contentType:'text/html',body:'login'}),{times:1})
   await ops.getByLabel(/跨页勾选全部匹配待办/).check()
   await ops.getByText('导出运营待办（1）').click()
   await ops.getByText(/无法核实账户权限或报表已过期/).waitFor()
   await ops.getByText('导出运营待办（0）').waitFor()
 }
 for(const action of ['promotedStock','verifyExport']){
   stockDenied=503
   const expiry=r=>r.request().postDataJSON()?.action===action
     ?r.fulfill({status:409,json:{code:'REPORT_WINDOW_EXPIRED'}}):r.fallback()
   await p.route('**/ads/live',expiry)
   await ops.getByLabel(/跨页勾选全部匹配待办/).check()
   await ops.getByText('导出运营待办（1）').click()
   await ops.getByText(/美西日期已变化，已停止导出/).waitFor()
   await ops.getByText('导出运营待办（0）').waitFor()
   await p.unroute('**/ads/live',expiry)
 }
 assert.equal(unexpected,0)
 p.off('download',unexpectedFile)
 stockDenied=false
 console.log('PASS transient stock failure redacted and revoked access stops export')
 await ops.getByLabel('运营目标 ACoS %').fill('30')
 assert.ok(await ops.getByText('导出运营待办（0）').isDisabled())
 assert.equal(liveCalls,initialLiveCalls)
 console.log('PASS filtered task export excludes other groups and goal change clears selection')
 await p.getByPlaceholder('输入运营目标').fill('30')
 await p.getByText(/已核实整份/).click()
 await p.getByText(/全选筛选结果/).click()
 await p.getByText('已选 2 项 · 花费 $20.00 · 7 天销售 $50.00 · ACoS 40.0% · 点击 40 · 7 天订单 1 · 转化率 2.50%').waitFor()
 await p.getByText(/花费超目标 \$5\.00.*达标还需销售额 \$16\.67/).waitFor()
 const performancePanel=p.getByRole('group',{name:'在线效果筛选'})
 await performancePanel.getByLabel('ACoS 上限 %').fill('20')
 await performancePanel.getByText('应用上限').click()
 await p.getByText('导出当前勾选（1）').waitFor()
 await performancePanel.getByText('当前 ≤ 20%（排除无销售额项）').waitFor()
 await performancePanel.getByLabel('效果范围').selectOption('above')
 await p.getByText('没有匹配的搜索词。').waitFor()
 await performancePanel.getByLabel('效果范围').selectOption('waste')
 await p.getByLabel('选择 beta',{exact:true}).waitFor()
 assert.equal(await p.getByLabel('选择 alpha',{exact:true}).count(),0)
 await performancePanel.getByText('重置效果条件').click()
 await p.getByText('导出当前勾选（2）').waitFor()
 await performancePanel.getByLabel('花费 ≥ USD').selectOption('10')
 await performancePanel.getByLabel('点击 ≥').selectOption('20')
 await performancePanel.getByLabel('仅 7 天零订单').check()
 await p.getByText('已选 1 项 · 花费 $10.00 · 7 天销售 $0.00 · ACoS — · 点击 20 · 7 天订单 0 · 转化率 0.00%').waitFor()
 await p.getByText(/花费超目标 \$10.*达标还需销售额 \$33/).waitFor()
 const wasteFile=p.waitForEvent('download')
 await p.getByText('导出当前勾选（1）').click()
 const wasteCsv=require('fs').readFileSync(await (await wasteFile).path(),'utf8')
 assert(wasteCsv.includes('beta')&&!wasteCsv.includes('alpha')&&wasteCsv.includes('达标还需销售额 $33.33'))
 await performancePanel.getByText('重置效果条件').click()
 await p.getByLabel('排序',{exact:true}).selectOption('ACoS 升序')
 const sortedFile=p.waitForEvent('download')
 await p.getByText('导出当前勾选（2）').click()
 const sortedCsv=require('fs').readFileSync(await (await sortedFile).path(),'utf8')
 assert.equal(sortedCsv.split('达标还需销售额 $16.67').length,2)
 assert(sortedCsv.includes('已选 2 项 · 花费 $20.00')&&sortedCsv.includes('ACoS 40.0%'))
 assert(sortedCsv.includes('alpha')&&sortedCsv.indexOf('alpha')<sortedCsv.indexOf('beta'))
 await p.getByLabel('搜索词筛选').fill('alpha')
 await p.getByText('已选 1 项 · 花费 $10.00 · 7 天销售 $50.00 · ACoS 20.0% · 点击 20 · 7 天订单 1 · 转化率 5.00%').waitFor()
 const dl=p.waitForEvent('download')
 await p.getByText('导出当前勾选（1）').click()
 assert.equal((await dl).suggestedFilename(),'美国站搜索词-2026-12-09-2026-12-15-全部来源-当前勾选.csv')
 const csv=require('fs').readFileSync(await (await dl).path(),'utf8')
 assert(csv.includes('alpha')&&!csv.includes('beta'))
 assert(csv.includes('"当前勾选","alpha"')&&csv.includes('"ACoS 升序"'))
 await p.getByText('广告组表现 · 2 组').click()
 const overview=p.getByRole('table',{name:'广告组效果明细'})
 const top=overview.locator('tbody tr').first()
 assert.match(await top.innerText(),/Campaign \/ Other.*10.00.*1 词/s)
 await p.getByLabel('广告组排序').selectOption('acos')
 assert.match(await top.innerText(),/Campaign \/ Group.*20.0%/s)
 await p.getByLabel('查找活动或广告组').fill('GROUP')
 assert.equal(await overview.locator('tbody tr').count(),1)
 await top.getByText('复核该组').click()
 assert.equal(await p.getByLabel('广告活动 / 广告组').inputValue(),'Campaign / Group')
 await p.getByText('广告组表现 · 2 组').click()
 console.log('PASS group ranking, zero sales spend, search and scope selection')
 await p.getByRole('cell',{name:'alpha',exact:true}).waitFor()
 assert.equal(await p.getByRole('cell',{name:'beta',exact:true}).count(),0)
 assert.equal(await p.getByPlaceholder('输入运营目标').inputValue(),'')
 await p.getByLabel('同组关键词配置').selectOption('精准暂停')
 await p.getByText('没有匹配的搜索词。').waitFor()
 await p.getByLabel('同组关键词配置').selectOption('精准启用')
 await p.getByText('没有匹配的搜索词。').waitFor()
 await p.getByLabel('同组关键词配置').selectOption('否定精准启用')
 await p.getByText('没有匹配的搜索词。').waitFor()
 await p.getByLabel('同组关键词配置').selectOption('活动否定精准启用')
 await p.getByRole('cell',{name:'alpha',exact:true}).waitFor()
 await p.getByPlaceholder('输入运营目标').fill('30')
 await p.getByText(/已核实整份/).click()
 await p.getByText(/全选筛选结果/).click()
 await p.getByText('已选 1 项 · 花费 $10.00 · 7 天销售 $50.00 · ACoS 20.0% · 点击 20 · 7 天订单 1 · 转化率 5.00%').waitFor()
 await p.getByLabel('人工执行回执').fill('receipt-test')
 await p.getByText('登记勾选项（1）').click()
 await p.getByLabel('搜索词筛选').fill('no-match')
 const all=p.waitForEvent('download')
 await p.getByText('导出本组全部登记（1）').click()
 assert.equal((await all).suggestedFilename(),'美国站搜索词-2026-12-09-2026-12-15-广告组1-全部登记.csv')
 const allCsv=require('fs').readFileSync(await (await all).path(),'utf8')
 assert(allCsv.includes('已选花费未超目标')&&allCsv.includes('已选 1 项 · 花费 $10.00'))
 assert(allCsv.includes('receipt-test')&&allCsv.includes('本组全部登记')&&!allCsv.includes('no-match'))
 await p.getByText('广告组表现 · 2 组').click()
 await p.getByLabel('查找活动或广告组').fill('other')
 let groupPrompt=''
 p.once('dialog',async d=>{groupPrompt=d.message();await d.dismiss()})
 await top.getByText('复核该组').click()
 assert.match(groupPrompt,/复核草稿/)
 assert.equal(await p.getByLabel('广告活动 / 广告组').inputValue(),'Campaign / Group')
 assert.equal(await p.getByText('导出本组全部登记（1）').count(),1)
 await p.getByText('广告组表现 · 2 组').click()
 await p.getByLabel('广告活动 / 广告组').selectOption('')
 assert.equal(await p.getByLabel('广告活动 / 广告组').inputValue(),'Campaign / Group')
 const pages=p.getByRole('navigation',{name:'归档历史'})
 await pages.getByText('下一页').click()
 await p.locator('option[value="older"]').waitFor({state:'attached'})
 await pages.getByText('上一页').click()
 await p.locator('option[value="blocked"]:disabled').waitFor({state:'attached'})
 assert.equal(await p.getByLabel('平台归档复核').inputValue(),'')
 await p.getByLabel('平台归档复核').selectOption('fixture')
 await p.getByText('合并 2 行',{exact:false}).waitFor(); await p.getByRole('cell',{name:'25.0%',exact:true}).waitFor()
 await p.getByText('筛选合计 · 1 项').waitFor()
 const demoRow=p.getByRole('row').filter({hasText:'receipt demo'})
 for(const name of ['20.00%','50.00%','0.50'])await demoRow.getByRole('cell',{name,exact:true}).waitFor()
 const sourceSearch=p.getByLabel('搜索归档来源')
 const slowRequest=p.waitForRequest(req=>req.url().endsWith('/term-receipts')&&req.postDataJSON()?.query==='slow-read')
 await sourceSearch.fill('slow-read')
 await sourceSearch.press('Enter')
 await slowRequest
 await p.clock.fastForward(31000)
 await p.getByText('读取回执超时，点击重试').click()
 await p.getByText('当前筛选下没有搜索词。').waitFor()
 assert.equal(slowReads,2)
 assert.equal(await sourceSearch.inputValue(),'slow-read')
 console.log('PASS stalled read timeout retains query for explicit retry')
 await sourceSearch.fill('risk-check')
 await sourceSearch.press('Enter')
 await p.getByText('其他组同词出单（1）').click()
 await p.getByText(/仅列出本组零订单/).waitFor()
 await p.getByText('勾选本页未登记来源').click()
 p.once('dialog',d=>d.accept())
 await p.getByText('登记回执（1）').click()
 await p.getByText(/提交后未能刷新列表。回执服务暂时不可用/).waitFor()
 await p.getByText('按原筛选重新读取（不提交）').click()
 await p.getByText(/提交后未能刷新列表。无法访问当前账户回执/).waitFor()
 assert.equal(await p.getByText('勾选本页未登记来源').count(),0)
 await p.evaluate(()=>{
   const original=window.fetch
   window.fetch=(url,options)=>{
     if(!String(url).endsWith('/term-receipts'))return original(url,options)
     window.fetch=original
     return new Promise(resolve=>{window.releaseOldRead=()=>resolve(Response.json({data:{sourceVersion:'f'.repeat(64),items:[]}}))})
   }
 })
 await p.getByText('按原筛选重新读取（不提交）').click()
 await p.waitForFunction(()=>!!window.releaseOldRead)
 await p.evaluate(()=>window.dispatchEvent(new Event('pagehide')))
 await p.getByText('按原筛选重新读取（不提交）').waitFor({state:'detached'})
 await p.evaluate(()=>window.dispatchEvent(new Event('pageshow')))
 await p.getByText('继续观察 · 保留观察').waitFor()
 await p.evaluate(()=>window.releaseOldRead())
 console.log('PASS late manual readback discarded after leaving and restoring the report')
 await p.getByText(/回读时同期报告版本已变化/).waitFor()
 await p.getByText('继续观察 · 保留观察').waitFor()
 assert.equal(riskWrites,1)
 assert.equal(riskReads,3)
 assert.equal(await sourceSearch.inputValue(),'risk-check')
 await p.getByText('全部（1）',{exact:true}).click()
 await p.getByText(/仅列出本组零订单/).waitFor({state:'detached'})
 console.log('PASS post-save read failure retries the same risk filter without resubmission')
 await sourceSearch.fill('duplicate')
 await sourceSearch.press('Enter')
 await p.getByText('待登记（2）').waitFor()
 await p.getByText('其他组同词出单（1）').click()
 await p.getByText(/仅列出本组零订单/).waitFor()
 await p.getByText('筛选合计 · 1 项').waitFor()
 await p.getByText('待登记（2）').click()
 await p.getByText('筛选合计 · 2 项').waitFor()
 await p.getByText(/其中 1 项在其他组有同词订单.*1.00/).waitFor()
 await p.getByText(/去重搜索词 1 个/).waitFor()
 await p.getByText('筛选前其他组有同词订单，否词前请核对适用范围。').waitFor()
 await p.getByText(/筛选内零订单来源 1 项 · 花费 .*1/).waitFor()
 await p.getByText(/未登记花费 .*3.*其中零订单花费 .*1/).waitFor()
 await p.getByText('勾选本页未登记来源').click()
 const subtotal='已选 2 项 · 花费 $3.00 · 7 天销售 $10.00 · ACoS 30.0% · 点击 8 · 7 天订单 1 · 转化率 12.50%'
 await p.getByText(subtotal).waitFor()
 const decisionBox=p.getByLabel('归档决定',{exact:true})
 const previousDecision=await decisionBox.inputValue()
 await decisionBox.selectOption('拟否定')
 const warning='涉及 2 个广告组。有同名搜索词，请逐组核对。'
 await p.getByText(warning).waitFor()
 let prompt=''
 p.once('dialog',async d=>{prompt=d.message();await d.dismiss()})
 await p.getByText('登记回执（2）').click()
 assert(prompt.includes('所选 1 项在其他广告组有同词订单'))
 await decisionBox.selectOption(previousDecision)
 assert(prompt.includes(warning)&&prompt.includes(subtotal)&&prompt.includes('零订单 1 项，花费 $1.00'))
 assert.equal(attempts,0)
 await p.getByRole('checkbox',{name:'DEMO',exact:true}).uncheck()
 await p.getByText('已选 1 项 · 花费 $1.00 · 7 天销售 $0.00 · ACoS — · 点击 4 · 7 天订单 0 · 转化率 0.00%').waitFor()
 assert.equal(await p.getByText(warning).count(),0)
 p.once('dialog',d=>d.accept())
 await p.getByText('清除筛选',{exact:true}).click()
 await p.getByText('待登记（1）').waitFor()
 console.log('PASS duplicate group cancellation and weighted selection totals')
 await p.getByText('执行失败（0）').click()
 await p.getByText('当前筛选下没有搜索词。').waitFor()
 await p.getByText('待登记（1）').click()
 await p.getByText('勾选本页未登记来源').click()
 const archivePanel=p.getByRole('group',{name:'归档效果筛选'})
 await archivePanel.getByLabel('ACoS 上限 %').fill('25')
 const cappedRead=p.waitForRequest(req=>req.url().endsWith('/term-receipts')&&req.method()==='POST'&&req.postDataJSON().performance?.maxAcos===25)
 p.once('dialog',d=>d.accept())
 await archivePanel.getByText('应用上限').click()
 assert.equal((await cappedRead).postDataJSON().page,1)
 await p.getByText('登记回执（0）').waitFor()
 for(const mode of ['above','waste']){
   const next=p.waitForRequest(req=>req.url().endsWith('/term-receipts')&&req.method()==='POST'&&req.postDataJSON().performance?.mode===mode)
   await archivePanel.getByLabel('效果范围').selectOption(mode)
   const data=(await next).postDataJSON()
   assert.equal(data.performance.maxAcos,mode==='above'?25:undefined)
   assert.equal(data.page,1)
 }
 await archivePanel.getByText('重置效果条件').click()
 await p.getByText('勾选本页未登记来源').click()
 const sortSelector=p.getByLabel('归档排序')
 const reordered=p.waitForRequest(req=>req.url().endsWith('/term-receipts')&&req.method()==='POST'&&req.postDataJSON().sort==='点击降序')
 p.once('dialog',d=>d.accept())
 await sortSelector.selectOption('点击降序')
 assert.equal((await reordered).postDataJSON().page,1)
 await p.getByText('登记回执（0）').waitFor()
 await p.getByText('勾选本页未登记来源').click()
 const groupSelector=p.getByLabel('筛选归档广告组')
 for(const change of [
   ()=>groupSelector.selectOption({label:'#2 · Demo'}),
   ()=>p.getByText('执行失败（0）').click(),
   ()=>archivePanel.getByLabel('仅 7 天零订单').click(),
   ()=>p.getByLabel('筛选人工决定').selectOption('拟否定'),
   ()=>sortSelector.selectOption('花费降序')
 ]){
   let prompt=''
   p.once('dialog',async d=>{prompt=d.message();await d.dismiss()})
   await change()
   assert.match(prompt,/清空已勾选的 1 项回执/)
   await p.getByText('登记回执（1）').waitFor()
 }
 assert.equal(await groupSelector.inputValue(),'')
 assert.equal(await sortSelector.inputValue(),'点击降序')
 assert.equal(await p.getByLabel('筛选人工决定').inputValue(),'')
 assert.equal(await archivePanel.getByLabel('仅 7 天零订单').isChecked(),false)
 console.log('PASS cancelling scope changes preserves group, filter, order and receipt selection')
 await sourceSearch.fill('new draft')
 await p.getByLabel('仅精确匹配归档搜索词').check()
 p.once('dialog',d=>d.dismiss())
 await sourceSearch.press('Enter')
 assert(await p.getByText('登记回执（1）').isDisabled())
 await p.getByRole('button',{name:'撤销查询修改'}).click()
 assert.equal(await sourceSearch.inputValue(),'')
 assert.equal(await p.getByLabel('仅精确匹配归档搜索词').isChecked(),false)
 assert(await p.getByText('登记回执（1）').isEnabled())
 console.log('PASS undo unsent search restores receipt actions without losing selection')
 const scoped=p.waitForRequest(req=>req.url().endsWith('/term-receipts')&&req.method()==='POST'&&req.postDataJSON().group===2)
 p.once('dialog',d=>d.accept())
 await groupSelector.selectOption({label:'#2 · Demo'})
 await scoped
 await p.getByText('登记回执（0）').waitFor()
 await groupSelector.selectOption('')
 await p.getByText('勾选本页未登记来源').click()
 arrived=true
 displaced=true
 await p.clock.fastForward(61000)
 await p.getByText(/归档列表有更新/).waitFor()
 await p.getByRole('button',{name:'刷新列表',exact:true}).click()
 await p.locator('option[value="new"]').waitFor({state:'attached'})
 await p.getByText(/原归档已移出本页/).waitFor()
 displaced=false
 arrived=false
 await p.clock.fastForward(61000)
 await p.getByText(/归档列表有更新/).waitFor()
 await p.getByRole('button',{name:'刷新列表',exact:true}).click()
 await p.getByText(/原归档已移出本页/).waitFor({state:'detached'})
 arrived=true
 assert.equal(await p.getByLabel('平台归档复核').inputValue(),'fixture')
 await p.getByText('登记回执（1）').waitFor()
 const attribution=p.getByLabel('已核实 7 天归因期').last()
 await attribution.check()
 changed=true
 await p.getByText('刷新归档回执并清空勾选').click()
 await p.getByText('当前筛选结果已变化，勾选已清空，请重新核对。').waitFor()
 assert.equal(await attribution.isChecked(),false)
 await attribution.check()
 await p.getByText('登记回执（0）').waitFor()
 await p.getByText('刷新归档回执并清空勾选').click()
 await p.getByText('当前筛选结果未变化，勾选已清空。').waitFor()
 assert.equal(await attribution.isChecked(),true)
 await attribution.uncheck()
 assert.equal(attempts,0)
 await p.getByText('勾选本页未登记来源').click()
 const box=p.locator('fieldset').filter({hasText:'勾选本页未登记来源'}).last()
 await box.getByLabel('目标 ACoS %').fill('30')
 assert(await p.getByText('登记回执（1）').isDisabled())
 await box.getByLabel('最低点击').fill('3')
 await box.getByLabel('已核实 7 天归因期').check()
 await box.getByText(/检查是否已投放/).waitFor()
 await box.getByLabel('归档决定').selectOption('拟否定')
 await box.getByText('达到目标，仍拟否定').waitFor()
 await box.getByText(/选中项有 1 项需额外复核/).waitFor()
 await box.getByLabel('归档决定').selectOption('继续观察')
 assert.equal(await box.getByText(/选中项有 1 项需额外复核/).count(),0)
 console.log('PASS decision warning follows current selection without changing submission')
 await p.getByText('登记回执（1）').click()
 assert.equal(saved,false)
 rejectRevision=true
 p.once('dialog',d=>d.accept())
 await p.getByText('登记回执（1）').click()
 await p.getByText(/同期报告版本已变化，本次未登记/).waitFor()
 await p.getByText('登记回执（0）').waitFor()
 assert.equal(await box.getByLabel('已核实 7 天归因期').isChecked(),false)
 assert.equal(checks,0)
 rejectRevision=false
 await p.getByText('勾选本页未登记来源').click()
 await box.getByLabel('已核实 7 天归因期').check()
 console.log('PASS changed sibling archive invalidates selection without retry or receipt verification')
 p.once('dialog',d=>d.accept())
 await p.getByText('登记回执（1）').click()
 await p.getByText('继续观察 · 保留观察').waitFor()
 await p.getByText(/已核实本人原回执 1 项/).waitFor()
 await box.getByLabel('目标 ACoS %').fill('10')
 await box.getByText(/达标候选 · 目标 30%/).waitFor()
 await box.getByText('规则 v1 · 登记时的建议').waitFor()
 await box.getByText('决定差异（1）').click()
 const reviewOnly=p.locator('fieldset').filter({hasText:'按登记时的建议和人工决定对照'}).last()
 await reviewOnly.getByText('达到目标，仍拟否定 · 1 项').waitFor()
 assert.equal(await reviewOnly.getByLabel('归档决定').count(),0)
 await reviewOnly.getByLabel('筛选人工决定').selectOption('拟否定')
 await reviewOnly.getByLabel('筛选原始执行结果').selectOption('人工已处理')
 await reviewOnly.getByText('清除筛选').waitFor()
 assert.equal(cross,true)
 const longQuery='x'.repeat(512)
 await reviewOnly.getByLabel('搜索归档来源').fill(longQuery)
 assert.equal(await reviewOnly.getByLabel('搜索归档来源').inputValue(),longQuery)
 assert(await reviewOnly.getByRole('button',{name:'查询来源'}).isDisabled())
 await reviewOnly.getByLabel('仅精确匹配归档搜索词').check()
 assert(await reviewOnly.getByRole('button',{name:'查询来源'}).isEnabled())
 await reviewOnly.getByLabel('仅精确匹配归档搜索词').uncheck()
 await reviewOnly.getByLabel('搜索归档来源').fill(' review example ')
 await reviewOnly.getByRole('button',{name:'查询来源'}).click()
 await reviewOnly.getByText(/当前查询范围为「review example」/).waitFor()
 assert.equal(searched,true)
 await reviewOnly.getByText(/同期另有 2 个绑定版本/).waitFor()
 await reviewOnly.getByText('美国站 · Demo · 2026-10-01 至 2026-10-07 · 报告 sp_fixture').waitFor()
 const exactMode=reviewOnly.getByLabel('仅精确匹配归档搜索词')
 await exactMode.check()
 assert(await reviewOnly.getByText('导出筛选全部（1）').isDisabled())
 const scopedRequest=p.waitForRequest(r=>r.url().endsWith('/term-receipts')&&r.postDataJSON().exact===true)
 await reviewOnly.getByRole('button',{name:'查询来源'}).click()
 assert.equal((await scopedRequest).postDataJSON().query,'review example')
 await reviewOnly.getByText(/仅精确匹配搜索词/).waitFor()
 const exactExport=p.waitForRequest(r=>r.url().endsWith('/term-receipts')&&r.postDataJSON().action==='EXPORT')
 const file=p.waitForEvent('download')
 await reviewOnly.getByText('导出筛选全部（1）').click()
 assert.equal((await file).suggestedFilename(),'美国站搜索词复盘-2026-10-01-2026-10-07-sp_fixture-aaaaaaaa.csv')
 assert.equal(require('fs').readFileSync(await (await file).path(),'utf8'),'demo,receipt')
 assert.equal((await exactExport).postDataJSON().exact,true)
 console.log('PASS filtered cross-page CSV download')
 await reviewOnly.getByText('清除筛选').click()
 await box.getByText('勾选本页未登记来源').waitFor()
 assert.equal(await box.getByLabel('仅精确匹配归档搜索词').isChecked(),false)
 assert.equal(await box.getByLabel('搜索归档来源').inputValue(),'')
 assert.equal(await box.getByLabel('筛选人工决定').inputValue(),'')
 assert.equal(await box.getByLabel('筛选原始执行结果').inputValue(),'')
 console.log('PASS original outcome and decision filters, reset, read-only discrepancy view')
 await box.getByText('决定差异（1）').click()
 await reviewOnly.getByLabel('搜索归档来源').fill('review example')
 await reviewOnly.getByRole('button',{name:'查询来源'}).click()
 await reviewOnly.getByText(/当前查询范围为「review example」/).waitFor()
 await p.evaluate(()=>{
   const original=window.fetch
   window.fetch=(url,options)=>{
     if(!String(url).endsWith('/term-receipts')||JSON.parse(options.body).action!=='EXPORT')return original(url,options)
     window.downloadPending=true
     return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>{
       window.downloadCancelled=true
       reject(new DOMException('cancelled','AbortError'))
     }))
   }
 })
 await reviewOnly.getByText('导出筛选全部（1）').click()
 await p.waitForFunction(()=>window.downloadPending)
 displaced=true
 await p.clock.fastForward(61000)
 await p.getByText(/归档列表有更新/).waitFor()
 await p.getByRole('button',{name:'刷新列表',exact:true}).click()
 await p.waitForFunction(()=>window.downloadCancelled,null,{timeout:3000})
 await p.getByText(/原归档已移出列表，已取消导出/).waitFor()
 assert.equal(await p.getByLabel('平台归档复核').inputValue(),'fixture')
 assert.equal(await reviewOnly.getByLabel('搜索归档来源').inputValue(),'review example')
 console.log('PASS displaced report cancels pending export and retains original query')
 displaced=false
 arrived=false
 await p.clock.fastForward(61000)
 await p.getByText(/归档列表有更新/).waitFor()
 await p.getByRole('button',{name:'刷新列表',exact:true}).click()
 await p.getByText(/原归档已移出本页/).waitFor({state:'detached'})
 await p.evaluate(()=>{window.downloadPending=false;window.downloadCancelled=false})
 await reviewOnly.getByText('导出筛选全部（1）').click()
 await p.waitForFunction(()=>window.downloadPending)
 await p.getByLabel('平台归档复核').selectOption('')
 await p.waitForFunction(()=>window.downloadCancelled,null,{timeout:3000})
 console.log('PASS report switch cancels outstanding export')
 assert.equal(attempts,1)
 assert.equal(checks,1)
 assert.equal(saved,true)
 console.log('PASS archive confirmation, cancel, readback')
 console.log('PASS receipt export and draft protection')
 console.log('PASS browser account, report, selection, filtered download')
 saved=false
 await p.evaluate(()=>{
   const original=window.fetch
   window.receiptCalls=[]
   window.fetch=(url,options)=>{
     if(!String(url).endsWith('/term-receipts'))return original(url,options)
     const action=JSON.parse(options.body).action
     window.receiptCalls.push(action)
     if(action==='RECORD')return Promise.reject(Error('lost reply'))
     if(action!=='VERIFY')return original(url,options)
     return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>{
       window.verificationCancelled=true
       reject(new DOMException('cancelled','AbortError'))
     }))
   }
 })
 await p.getByLabel('平台归档复核').selectOption('fixture')
 await p.getByText('勾选本页未登记来源').click()
 p.once('dialog',d=>d.accept())
 await p.getByText('登记回执（1）').click()
 await p.waitForFunction(()=>window.receiptCalls.includes('VERIFY'))
 p.once('dialog',d=>d.dismiss())
 await p.getByLabel('平台归档复核').selectOption('')
 assert.equal(await p.getByLabel('平台归档复核').inputValue(),'fixture')
 assert.equal(await p.evaluate(()=>!!window.verificationCancelled),false)
 p.once('dialog',d=>d.accept())
 await p.getByLabel('平台归档复核').selectOption('')
 await p.waitForFunction(()=>window.verificationCancelled,null,{timeout:3000})
 assert.deepEqual(await p.evaluate(()=>window.receiptCalls.slice(-2)),['RECORD','VERIFY'])
 console.log('PASS switching reports aborts pending readback without stale refetch or resubmission')
 await p.evaluate(()=>{
   const original=window.fetch
   window.receiptCalls=[]
   window.fetch=(url,options)=>{
     if(!String(url).endsWith('/term-receipts')||JSON.parse(options.body).action!=='RECORD')return original(url,options)
     window.receiptCalls.push('RECORD')
     return new Promise(resolve=>options.signal.addEventListener('abort',()=>{
       window.writeCancelled=true
       resolve(Response.json({data:{created:1,total:1}}))
     }))
   }
 })
 await p.getByLabel('平台归档复核').selectOption('fixture')
 await p.getByText('勾选本页未登记来源').click()
 p.once('dialog',d=>d.accept())
 await p.getByText('登记回执（1）').click()
 await p.waitForFunction(()=>window.receiptCalls.includes('RECORD'))
 p.once('dialog',d=>d.accept())
 await p.getByLabel('平台归档复核').selectOption('')
 await p.waitForFunction(()=>window.writeCancelled,null,{timeout:3000})
 assert.deepEqual(await p.evaluate(()=>window.receiptCalls.slice(window.receiptCalls.indexOf('RECORD'))),['RECORD'])
 assert.equal(await p.getByText(/新增 1 项/).count(),0)
 console.log('PASS late write reply after leaving report cannot trigger confirmation or refresh')
 await p.evaluate(()=>{
   const original=window.fetch
   window.fetch=(url,options)=>{
     if(!String(url).endsWith('/term-receipts')||JSON.parse(options.body).action!=='READ')return original(url,options)
     if(window.allowReopen)return original(url,options)
     return new Promise(resolve=>{window.rejectReopen=()=>resolve(Response.json({},{status:403}))})
   }
 })
 await p.getByLabel('平台归档复核').selectOption('fixture')
 await p.waitForFunction(()=>!!window.rejectReopen)
 await p.getByText('核验归档与权限中…').waitFor()
 assert.equal(await p.getByText('勾选本页未登记来源').count(),0)
 await p.evaluate(()=>window.rejectReopen())
 await p.getByText(/无法访问当前账户回执，请核对复核权限/).waitFor()
 assert.equal(await p.getByText('勾选本页未登记来源').count(),0)
 console.log('PASS reopened report hides previous rows during delayed authorization and after denial')
 await p.evaluate(()=>{window.allowReopen=true})
 const freshRead=p.waitForRequest(r=>r.url().endsWith('/term-receipts')&&r.postDataJSON().action==='READ')
 await p.getByText(/无法访问当前账户回执，请核对复核权限/).click()
 assert.equal((await freshRead).postDataJSON().reportId,'fixture')
 await p.getByText('登记回执（0）').waitFor()
 assert.equal(await p.getByLabel('已核实 7 天归因期').isChecked(),false)
 assert.equal(await p.getByText(/新增 1 项/).count(),0)
 console.log('PASS renewed permission reloads original report without restoring old approval choices')
 const hideReceipts=async()=>{
   await p.evaluate(()=>{
     Object.defineProperty(document,'hidden',{value:true,configurable:true})
     document.dispatchEvent(new Event('visibilitychange'))
   })
   await p.getByText('勾选本页未登记来源').waitFor({state:'detached'})
 }
 const returnToReceipts=async()=>{
   await p.evaluate(()=>{
     delete document.hidden
     document.dispatchEvent(new Event('visibilitychange'))
   })
 }
 await p.getByText('勾选本页未登记来源').click()
 await p.getByText('登记回执（1）').waitFor()
 await hideReceipts()
 await returnToReceipts()
 await p.getByText('登记回执（1）').waitFor()
 await hideReceipts()
 changed=false
 await returnToReceipts()
 await p.getByText('登记回执（0）').waitFor()
 await p.getByText(/离开期间复核结果有变化/).waitFor()
 console.log('PASS unchanged receipt version retains selection across tabs, changed version clears it')
 await p.evaluate(()=>{window.writeCancelled=false;window.receiptCalls=[]})
 await p.getByText('勾选本页未登记来源').click()
 p.once('dialog',d=>d.accept())
 await p.getByText('登记回执（1）').click()
 await p.waitForFunction(()=>window.receiptCalls.includes('RECORD'))
 await hideReceipts()
 await p.waitForFunction(()=>window.writeCancelled)
 await returnToReceipts()
 await p.getByText(/离开页面时登记尚未确认/).waitFor()
 await p.getByText('登记回执（0）').waitFor()
 assert.deepEqual(await p.evaluate(()=>window.receiptCalls),['RECORD','READ'])
 console.log('PASS interrupted write prompts original receipt review without resubmission')
 await hideReceipts()
 await p.evaluate(()=>{window.allowReopen=false;window.rejectReopen=null})
 await returnToReceipts()
 await p.waitForFunction(()=>!!window.rejectReopen)
 assert.equal(await p.getByText('勾选本页未登记来源').count(),0)
 await p.evaluate(()=>window.rejectReopen())
 await p.getByText(/无法访问当前账户回执，请核对复核权限/).waitFor()
 assert.equal(await p.getByText('勾选本页未登记来源').count(),0)
 console.log('PASS delayed and denied authorization after returning to tab keeps previous report hidden')
 many=true
 await p.setViewportSize({width:390,height:840})
 await p.goto('http://localhost/ads/optimization',{waitUntil:'domcontentloaded'})
 await p.getByLabel('在线搜索词报告期间').selectOption('mature')
 await p.getByText('读取平台搜索词报告').click()
 await p.getByText('广告组表现 · 13 组').click()
 const searchGroups=p.getByLabel('查找活动或广告组')
 await searchGroups.fill('=group')
 await p.getByText('匹配 12 组 · 花费 $78.00 · 7 天销售额 $10.00 · ACoS 780.0%').waitFor()
 assert.equal(await overview.locator('tbody tr').count(),10)
 await p.getByLabel('对比 =group-12',{exact:true}).check()
 await p.getByText('下一页广告组').click()
 await p.getByLabel('对比 =group-1',{exact:true}).check()
 assert.equal(await overview.locator('tbody tr').count(),2)
 assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
 const groupsDownload=p.waitForEvent('download')
 await p.getByText('导出匹配的全部 12 组').click()
 const groupsCsv=require('fs').readFileSync(await (await groupsDownload).path(),'utf8')
 const lines=groupsCsv.split('\r\n')
 assert.equal(lines.length,13)
 assert(!groupsCsv.includes('exclude'))
 assert(lines[1].includes(`'=group-12`)&&lines[12].includes(`'=group-1"`))
 assert(lines[1].includes(`"'=group"`))
 const groupFilter=p.getByRole('group',{name:'广告组效果筛选'})
 await groupFilter.getByLabel('仅 7 天零订单').check()
 await p.getByText('导出匹配的全部 10 组').waitFor()
 await groupFilter.getByLabel('花费 ≥ USD').selectOption('10')
 await p.getByText('匹配 3 组 · 花费 $33.00 · 7 天销售额 $0.00 · ACoS —').waitFor()
 const filteredDownload=p.waitForEvent('download')
 await p.getByText('导出匹配的全部 3 组').click()
 const filteredGroups=require('fs').readFileSync(await (await filteredDownload).path(),'utf8')
 assert.equal(filteredGroups.split('\r\n').length,4)
 assert(filteredGroups.includes('"10","0","是"'))
 await p.getByText('对比已选广告组（2）').click()
 await p.getByText('无销售词花费合计 $12.00 · 占比 92.3%').waitFor()
 assert.equal(await overview.locator('tbody tr').count(),2)
 await p.getByLabel('广告组排序').selectOption('zeroShare')
 const comparison=p.waitForEvent('download')
 await p.getByText('导出对比 2 组').click()
 const compared=require('fs').readFileSync(await (await comparison).path(),'utf8').split('\r\n')
 assert.equal(compared.length,3)
 assert(compared[1].includes('group-12')&&compared[1].includes('"跨页对比","","无销售词花费占比"'))
 assert(compared[2].includes('"0.00"')&&!compared[2].includes('"10","0","是"'))
 await p.getByText('跨组重复搜索词 · 12 个').click()
 const mixed=p.getByLabel(/仅看部分组有销售/)
 await mixed.check()
 await p.getByText('组间销售表现分化',{exact:true}).waitFor()
 await p.getByText(/=group-1 · 花费 .*10.00/).waitFor()
 await p.getByText(/=group-12 · 花费 .*0.00/).waitFor()
 assert.equal(await p.getByText('导出全部匹配词（1）').count(),1)
 await mixed.uncheck()
 await p.getByText('下一页重复词').click()
 const overlapFile=p.waitForEvent('download')
 await p.getByText('导出全部匹配词（12）').click()
 const overlapCsv=require('fs').readFileSync(await (await overlapFile).path(),'utf8').split('\r\n')
 assert.equal(overlapCsv.length,25)
 assert(overlapCsv[1].includes('term0')&&overlapCsv[2].includes('group-12'))
 assert(overlapCsv[3].includes(`"'=shared-`)&&overlapCsv[3].includes('精准暂停'))
 const findShared=p.getByLabel('查找跨组搜索词')
 await findShared.fill('=SHARED-10')
 const oneFile=p.waitForEvent('download')
 await p.getByText('导出全部匹配词（1）').click()
 const oneCsv=require('fs').readFileSync(await (await oneFile).path(),'utf8').split('\r\n')
 assert.equal(oneCsv.length,3)
 assert(oneCsv[1].includes(`"'=SHARED-10"`)&&oneCsv[2].includes('shared-10'))
 await findShared.fill('=shared-1')
 const jump=n=>p.getByRole('button',{name:'复核 =group-'+n+' 的 =shared-1',exact:true})
 await jump(12).click()
 assert.equal(await p.getByLabel('广告活动 / 广告组').inputValue(),'=group-12')
 assert.equal(await p.getByLabel('搜索词筛选').inputValue(),'=shared-1')
 await p.getByText('查询本组原定位词回执「=shared-1」').click()
 await p.getByText(/尚无同版本可信归档/).waitFor()
 await p.getByText('收起归档回执').click()
 await p.getByPlaceholder('输入运营目标').fill('30')
 await p.getByText(/已核实整份/).click()
 await p.getByText('全选筛选结果（1）').click()
 const exactDownload=p.waitForEvent('download')
 await p.getByText('导出当前勾选（1）').click()
 const exactCsv=require('fs').readFileSync(await (await exactDownload).path(),'utf8')
 assert(exactCsv.includes('"精确"')&&!exactCsv.includes('shared-10'))
 await p.getByLabel('人工执行回执').fill('keep')
 p.once('dialog',d=>d.dismiss())
 await jump(1).click()
 assert.equal(await p.getByLabel('人工执行回执').inputValue(),'keep')
 assert.equal(await p.getByLabel('广告活动 / 广告组').inputValue(),'=group-12')
 await p.getByLabel('人工执行回执').fill('')
 await jump(1).click()
 assert.equal(await p.getByLabel('广告活动 / 广告组').inputValue(),'=group-1')
 await p.getByLabel('搜索词筛选').fill('  =SHARED-1  ')
 await p.getByPlaceholder('输入运营目标').fill('30')
 await p.getByText(/已核实整份/).click()
 await p.getByText('全选筛选结果（1）').waitFor()
 await p.getByLabel('搜索词完全相同').uncheck()
 await p.getByText('全选筛选结果（2）').waitFor()
 await p.getByLabel('搜索词完全相同').check()
 await p.getByLabel('同组关键词配置').selectOption('精准启用')
 await p.getByText('没有匹配的搜索词。').waitFor()
 await p.getByText('已精确定位 · 查看组内全部词').click()
 await p.getByText('全选筛选结果（12）').waitFor()
 assert.equal(await p.getByLabel('搜索词筛选').inputValue(),'')
 console.log('PASS exact group term drill-down, CSV and cancelled switch keeps receipt')
 await findShared.fill('absent')
 assert(await p.getByText('导出全部匹配词（0）').isDisabled())
 console.log('PASS overlap paging, all matching sources, formula escaping, unknown and empty filters')
 await p.getByText('返回筛选').click()
 await p.getByText('导出匹配的全部 3 组').waitFor()
 await p.getByText('清空对比').click()
 await groupFilter.getByText('重置效果条件').click()
 await searchGroups.fill('not-present')
 assert(await p.getByText('导出匹配的全部 0 组').isDisabled())
 await searchGroups.fill('')
 assert.equal(await overview.locator('tbody tr').count(),10)
 console.log('PASS mobile group pagination, filtered totals and full ordered spreadsheet-safe CSV')
 twoAccounts=true
 saved=false
 await p.setViewportSize({width:1280,height:900})
 await p.goto('http://localhost/ads/optimization',{waitUntil:'domcontentloaded'})
 const account=p.locator('button[role=combobox]').first()
 await account.click()
 await p.getByRole('option',{name:/Demo/}).click()
 await p.getByLabel('在线搜索词报告期间').selectOption('mature')
 await p.getByText('读取平台搜索词报告').click()
 await ops.getByLabel(/跨页勾选全部匹配待办/).check()
 await p.evaluate(()=>{
   const original=window.fetch
   window.fetch=(url,init)=>{
     if(String(url).endsWith('/ads/live')&&JSON.parse(init.body).action==='verifyExport'){
       window.fetch=original
       window.exportSignal=init.signal
       return new Promise(resolve=>{window.releaseExport=()=>resolve(Response.json({verified:true}))})
     }
     return original(url,init)
   }
 })
 p.on('download',unexpectedFile)
 await ops.getByText(/导出运营待办（/).click()
 await p.waitForFunction(()=>!!window.releaseExport)
 await account.click()
 await p.getByRole('option',{name:/Second/}).click()
 await account.filter({hasText:'Second'}).waitFor()
 assert(await p.evaluate(()=>{window.releaseExport();return window.exportSignal.aborted}))
 await account.click()
 await p.getByRole('option',{name:/Demo/}).click()
 assert.equal(unexpected,0)
 p.off('download',unexpectedFile)
 console.log('PASS account switch cancels pending export even when late permission succeeds')
 await p.getByLabel('平台归档复核').selectOption('fixture')
 await p.getByText('勾选本页未登记来源').click()
 p.once('dialog',d=>d.dismiss())
 await pages.getByText('下一页').click()
 await p.getByText('登记回执（1）').waitFor()
 for(const accept of [false,true]){
   await account.click()
   p.once('dialog',d=>accept?d.accept():d.dismiss())
   await p.getByRole('option',{name:/Second/}).click()
   if(!accept)await p.getByText('登记回执（1）').waitFor()
 }
 await account.filter({hasText:'Second'}).waitFor()
 assert.equal(await p.getByLabel('平台归档复核').inputValue(),'')
 assert.equal(await p.getByText('登记回执（1）').count(),0)
 console.log('PASS report paging and account switch protect pending receipt selection')
 await p.getByLabel('平台归档复核').selectOption('fixture')
 await p.getByText('刷新归档回执并清空勾选').waitFor()
 await p.evaluate(()=>{
   const original=window.fetch
   window.fetch=(url,options)=>{
     if(!String(url).endsWith('/term-receipts'))return original(url,options)
     window.fetch=original
     return new Promise(resolve=>{window.lateSecond=()=>resolve(Response.json({data:{version:'stale',items:[]}}))})
   }
 })
 await p.getByText('刷新归档回执并清空勾选').click()
 await p.waitForFunction(()=>!!window.lateSecond)
 await account.click()
 await p.getByRole('option',{name:/Demo/}).click()
 await account.filter({hasText:'Demo'}).waitFor()
 await p.getByLabel('平台归档复核').selectOption('fixture')
 await p.getByText('勾选本页未登记来源').click()
 await p.evaluate(()=>window.lateSecond())
 await p.getByText('登记回执（1）').waitFor()
 assert.equal(await p.getByText(/当前筛选结果已变化/).count(),0)
 console.log('PASS old account refresh cannot clear the new account selection')
 await p.evaluate(()=>{
   const original=window.fetch
   window.locateAttempts=0
   window.readWhileLocating=false
   window.fetch=(url,options)=>{
     const u=new URL(url,location.href)
     const reportScope={accountId:u.searchParams.get('accountId'),source:'API',reportType:'SEARCH_TERM'}
 if(u.pathname.endsWith('/reports')&&u.searchParams.get('reportId')==='fixture'){
       if(++window.locateAttempts===1)return Promise.resolve(Response.json({},{status:503}))
       return new Promise(resolve=>{window.allowLocate=()=>{window.located=true;resolve(original(url,options))}})
     }
     if(u.pathname.endsWith('/term-receipts')&&window.locateAttempts&&!window.located)window.readWhileLocating=true
     return original(url,options)
   }
 })
 displaced=true
 await p.clock.fastForward(61000)
 await p.getByText(/归档列表有更新/).waitFor()
 await p.getByRole('button',{name:'刷新列表',exact:true}).click()
 await p.getByText('核对原归档失败，重新核对原版本').click()
 await p.waitForFunction(()=>!!window.allowLocate)
 await p.getByText('正在核对原归档…').waitFor()
 assert.equal(await p.evaluate(()=>window.readWhileLocating),false)
 await p.evaluate(()=>window.allowLocate())
 await p.getByText('登记回执（0）').waitFor()
 assert.equal(await p.getByLabel('平台归档复核').inputValue(),'fixture')
 console.log('PASS failed archive lookup waits for original version before reading receipts')
 mismatch=true
 displaced=false
 arrived=false
 await p.clock.fastForward(61000)
 await p.getByText(/归档列表有更新/).waitFor()
 await p.getByRole('button',{name:'刷新列表',exact:true}).click()
 await p.getByText(/原归档与当前广告账户绑定不符/).waitFor()
 assert.equal(await p.getByLabel('平台归档复核').inputValue(),'')
 assert.equal(await p.getByText('勾选本页未登记来源').count(),0)
 assert.equal(await p.locator('option[value="fixture"]:disabled').count(),1)
 mismatch=false
 arrived=true
 await p.clock.fastForward(61000)
 await p.getByText(/归档列表有更新/).waitFor()
 await p.getByRole('button',{name:'刷新列表',exact:true}).click()
 await p.locator('option[value="fixture"]:enabled').waitFor({state:'attached'})
 assert.equal(await p.getByLabel('平台归档复核').inputValue(),'')
 await p.getByLabel('平台归档复核').selectOption('fixture')
 await p.getByText('登记回执（0）').waitFor()
 assert.equal(await p.getByText(/原归档与当前广告账户绑定不符/).count(),0)
 console.log('PASS binding mismatch clears receipt selection until explicit reopening')
 await p.evaluate(()=>{
   const original=window.fetch
   window.fetch=(url,options)=>{
     const u=new URL(url,location.href)
     if(u.pathname.endsWith('/reports')&&u.searchParams.get('reportId')==='fixture')
       return Promise.resolve(Response.json({data:{items:[]}}))
     return original(url,options)
   }
 })
 arrived=false
 await p.clock.fastForward(61000)
 await p.getByText(/归档列表有更新/).waitFor()
 displaced=true
 await p.getByRole('button',{name:'刷新列表',exact:true}).click()
 await p.getByText(/未找到原归档，已取消选择/).waitFor()
 assert.equal(await p.getByLabel('平台归档复核').inputValue(),'')
 assert.equal(await p.getByText('勾选本页未登记来源').count(),0)
 console.log('PASS missing original report never selects the latest report')
 await p.evaluate(()=>{
   const original=window.fetch
   window.fetch=(url,options)=>{
     const u=new URL(url,location.href)
     if(u.pathname.endsWith('/reports')&&u.searchParams.get('limit')==='1'&&!u.searchParams.has('reportId'))
       return Promise.resolve(Response.json({code:'ACCOUNT_CHANGED'},{status:409}))
     return original(url,options)
   }
 })
 await p.clock.fastForward(61000)
 await p.getByText(/已关闭复核内容/).first().waitFor()
 assert.equal(await p.getByLabel('平台归档复核').count(),0)
 console.log('PASS account change during archive polling closes review')
 accountVersion=undefined
 twoAccounts=displaced=mismatch=false
 await p.reload({waitUntil:'domcontentloaded'})
 await p.getByLabel('平台归档复核').selectOption('fixture')
 await p.getByText('勾选本页未登记来源').click()
 await p.evaluate(()=>{
   const original=window.fetch
   window.lateFiles=0
   HTMLAnchorElement.prototype.click=function(){window.lateFiles++}
   window.fetch=(url,options)=>{
     if(String(url).endsWith('/term-receipts')&&JSON.parse(options.body).action==='EXPORT')
       return new Promise(resolve=>{
         window.releaseCSV=()=>resolve(new Response('late',{headers:{'Content-Type':'text/csv'}}))
         options.signal.addEventListener('abort',()=>{window.cancelledCSV=true})
       })
     return original(url,options)
   }
 })
 await p.getByText(/导出筛选全部/).first().click()
 await p.waitForFunction(()=>!!window.releaseCSV)
 accountVersion='2026-12-22T00:00:00.000Z'
 await p.evaluate(()=>{
   const original=window.fetch
   window.fetch=(url,options)=>{
     const u=new URL(url,location.href)
     if(u.pathname.endsWith('/reports')&&u.searchParams.get('limit')==='1'&&!u.searchParams.has('accountVersion'))
       return Promise.resolve(Response.json({code:'ACCOUNT_CHANGED'},{status:409}))
     return original(url,options)
   }
 })
 const newList=p.waitForResponse(res=>res.url().includes('/reports?')&&new URL(res.url()).searchParams.get('accountVersion')===accountVersion)
 await p.clock.fastForward(61000)
 await newList
 assert.equal(await p.getByLabel('平台归档复核').inputValue(),'')
 assert.equal(await p.getByText('勾选本页未登记来源').count(),0)
 await p.waitForFunction(()=>window.cancelledCSV)
 await p.evaluate(()=>window.releaseCSV())
 assert.equal(await p.evaluate(()=>window.lateFiles),0)
 console.log('PASS same account rebind clears previous receipt selection and rejects late CSV')
 await pages.getByText('下一页').click()
 await p.getByLabel('平台归档复核').selectOption('older')
 await p.clock.fastForward(61000)
 assert.equal(await p.getByText(/归档列表有更新/).count(),0)
 assert.equal(await p.getByLabel('平台归档复核').inputValue(),'older')
 await p.evaluate(()=>{
   const original=window.fetch
   window.fetch=(url,options)=>{
     const u=new URL(url,location.href)
     if(u.pathname.endsWith('/reports')&&u.searchParams.get('limit')==='1')
       return Promise.resolve(Response.json({},{status:403}))
     return original(url,options)
   }
 })
 await p.clock.fastForward(61000)
 await p.getByText(/已关闭复核内容/).first().waitFor()
 assert.equal(await p.getByLabel('平台归档复核').count(),0)
 console.log('PASS archive page two keeps selection without false updates and closes on revoked access')
 }finally{await b.close()}
})()
