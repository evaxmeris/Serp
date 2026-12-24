// 隔离构建产物，所有网络和身份均为测试替身。
const {chromium}=require('playwright')
const assert=require('node:assert/strict')
;(async()=>{
 const browser=await chromium.launch()
 try{
  const page=await browser.newPage({viewport:{width:390,height:840}})
  page.setDefaultTimeout(5000)
  const data={available:true,inbox:1,pending:1,more:false,items:[
    {card_id:'a'.repeat(64),topic:'测试配方',version:2,status:'inbox'},
    {card_id:'b'.repeat(64),topic:'测试反馈',version:1,status:'pending_review',previewHint:'size_limit'}]}
  let queue=data,opens=0
  await page.route('**/*',route=>{
    const req=route.request(),p=new URL(req.url()).pathname
    if(p.startsWith('/_next/static/'))return route.fulfill({path:process.cwd()+'/.next/'+p.slice(7)})
    if(p==='/knowledge')return route.fulfill({path:process.cwd()+'/.next/server/app/knowledge.html'})
    if(p==='/api/v1/knowledge'){
      const body=req.postDataJSON()
      if(body.action==='reviewPreflight'){
        if(queue.pending===26){
          assert.deepEqual(body.cards,[1,23].map(index=>({index,version:1,card_id:queue.items[index].card_id})))
          return route.fulfill({json:{preflightOnly:true,target:body.target,count:2}})
        }
        assert.deepEqual(body.cards,[{index:1,card_id:'b'.repeat(64),version:1}])
        if(body.target==='disputed')return route.fulfill({status:403,json:{}})
        return route.fulfill({json:{preflightOnly:true,target:'verified',count:1}})
      }
      if(body.action==='reviewExcerpt'){
        opens++
        if(opens===3)return route.fulfill({status:403,json:{}})
        assert.equal(body.index,1)
        assert.equal(body.card_id,'b'.repeat(64))
        return route.fulfill({json:{card_id:body.card_id,version:body.version,text:'<img> 合成内容',expiresAt:Date.now()+1400,ttlMs:1400}})
      }
      assert.deepEqual(Object.keys(body),body.cursor?['action','cursor']:['action'])
      if(body.cursor)assert.equal(body.cursor,'f'.repeat(64))
      return route.fulfill({json:body.action==='queue'?queue:{counts:{published:1}}})
    }
    return route.fulfill({status:503,json:{}})
  })
  await page.addInitScript(()=>localStorage.setItem('user',JSON.stringify({name:'Test',role:'admin',permissions:['*']})))
  await page.goto('http://localhost/knowledge')
  await page.getByText('测试配方').waitFor()
  await page.getByLabel('筛选审核状态').selectOption('pending_review')
  await page.getByText('测试反馈').waitFor()
  await page.getByText(/原件超过 32 MiB/).waitFor()
  await page.evaluate(()=>{
    const original=window.fetch
    window.fetch=(url,init)=>{
      if(JSON.parse(init.body).action!=='reviewPreflight')return original(url,init)
      window.fetch=original
      return new Promise(resolve=>{window.finishCheck=()=>resolve(Response.json({preflightOnly:true,target:'verified',count:1}))})
    }
  })
  assert(await page.getByText('核对通过权限').isDisabled())
  await page.getByLabel('全选本页筛选内待核验卡片').check()
  await page.getByText('核对通过权限').click()
  await page.getByText(/正在核对本批/).waitFor()
  await page.getByLabel('筛选审核状态').selectOption('inbox')
  await page.evaluate(()=>window.finishCheck())
  await page.getByLabel('筛选审核状态').selectOption('pending_review')
  assert.equal(await page.getByText(/均有「通过」授权/).count(),0)
  assert(await page.getByText('核对通过权限').isDisabled())
  await page.getByLabel('全选本页筛选内待核验卡片').check()
  await page.getByText('核对通过权限').click()
  await page.getByText(/均有「通过」授权/).waitFor()
  assert.equal(opens,0)
  await page.getByText('核对存疑权限').click()
  await page.getByText(/未能确认整批授权/).waitFor()
  assert.equal(await page.getByText('测试反馈').count(),0)
  await page.getByText('测试配方').waitFor({state:'detached'})
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  assert.equal(await page.getByText(/查看原件节选/).count(),0)
  queue={...data,items:[data.items[0],{...data.items[1],previewHint:'eligible',excerptEnabled:true}]}
  await page.getByRole('button',{name:'重新核验权限'}).click()
  const localSearch=page.getByLabel('筛选本页知识卡片')
  await page.getByLabel('筛选审核状态').selectOption('pending_review')
  await localSearch.fill('测试配方')
  await page.getByText('清除本页筛选').click()
  await localSearch.fill(' BBBBBBBB ')
  await page.getByText('测试配方').waitFor({state:'detached'})
  await page.getByText(/查看原件节选/).click()
  await page.getByText('<img> 合成内容').waitFor()
  assert.equal(await page.locator('pre img').count(),0)
  await page.getByText('<img> 合成内容').waitFor({state:'detached'})
  await page.getByText(/查看原件节选/).click()
  await page.getByText('<img> 合成内容').waitFor()
  await localSearch.fill('反馈')
  assert.equal(await page.locator('pre').count(),0)
  await page.getByLabel('筛选审核状态').selectOption('inbox')
  assert.equal(await page.locator('pre').count(),0)
  assert.equal(opens,2)
  await page.getByLabel('筛选审核状态').selectOption('pending_review')
  await page.getByText(/查看原件节选/).click()
  await page.getByText(/已隐藏审核列表/).waitFor()
  assert.equal(await page.getByText('测试反馈').count(),0)
  assert.equal(await page.locator('pre').count(),0)
  console.log('PASS explicit text-only excerpt, original queue index, expiry and filter change')
  const first={available:true,inbox:0,pending:26,more:true,nextCursor:'f'.repeat(64),
    items:Array.from({length:25},(_,i)=>({...data.items[1],topic:'卡片'+(i+1),card_id:i.toString(16).padStart(64,'0')}))}
  queue=first
  await page.getByRole('button',{name:'重新核验权限',exact:true}).click()
  await page.getByText('卡片25',{exact:true}).waitFor()
  await page.getByLabel('全选本页筛选内待核验卡片').check()
  await page.getByText(/已选 25 \/ 25 张/).waitFor()
  await page.getByLabel(/勾选待核验卡片 卡片25 /).uncheck()
  await page.getByText(/已选 24 \/ 25 张/).waitFor()
  await page.getByLabel('全选本页筛选内待核验卡片').check()
  await page.getByLabel('全选本页筛选内待核验卡片').uncheck()
  await page.getByLabel(/勾选待核验卡片 卡片24 /).check()
  await page.getByLabel(/勾选待核验卡片 卡片2 /).check()
  await page.getByText('核对存疑权限').click()
  await page.getByText(/2 张卡片均有「存疑」授权/).waitFor()
  queue={available:true,inbox:0,pending:26,offset:25,more:false,items:[{...data.items[1],topic:'卡片26'}]}
  await page.getByText('下一页').click()
  await page.getByText('卡片26').waitFor()
  assert(await page.getByText('核对通过权限').isDisabled())
  assert.equal(await page.getByText('卡片25').count(),0)
  assert(await page.getByText('下一页').isDisabled())
  queue=first
  await page.getByText('上一页').click()
  await page.getByText('卡片25').waitFor()
  queue={available:false}
  await page.getByText('下一页').click()
  await page.getByText(/队列已变化或授权失效/).waitFor()
  assert.equal(await page.getByText('卡片25').count(),0)
  console.log('PASS knowledge pagination, return and invalid cursor')
  queue={available:true,inbox:1,pending:1}
  await page.getByRole('button',{name:'重新核验权限',exact:true}).click()
  await page.getByText(/当前仅可查看统计/).waitFor()
  assert.equal(await page.getByText('测试反馈').count(),0)
  assert.equal(await page.getByText(/原件超过 32 MiB/).count(),0)
  queue={available:false}
  await page.getByRole('button',{name:'重新核验权限',exact:true}).click()
  await page.getByText(/私有卡片已隐藏/).waitFor()
  assert.equal(await page.locator('strong').filter({hasText:'1'}).count(),0)
  console.log('PASS knowledge preview, mobile filter, count-only and revocation')
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
