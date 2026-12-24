// Offline component test. Run from the repository root with Next.js and Playwright.
const ts=require('typescript')
module.exports=function(source){
  return ts.transpileModule(source,{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,
    module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2020}}).outputText
}
async function run(){
  const fs=require('node:fs'), path=require('node:path'), assert=require('node:assert/strict')
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'ads-dialog-'))
  fs.writeFileSync(path.join(dir,'fixture.tsx'),`
    import {createRoot} from 'react-dom/client'
    import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
    import {ReportUploadCard} from '@/components/ads/ReportUploadCard'
    const root=createRoot(document.getElementById('root'))
    window.switchAccount=id=>root.render(<QueryClientProvider client={new QueryClient()}>
      <ReportUploadCard accounts={{data:{items:[{id,name:"fixture",marketplace:{code:"CA"},access:{upload:true,live:false,receipts:false}}]}}} accountId={id} onAccountChange={()=>{}} onAnalyzed={()=>{window.staleAnalysis=true}}/>
    </QueryClientProvider>)
    window.switchAccount('fixture')
  `)
  fs.writeFileSync(path.join(dir,'perms.js'),"export const fmtFileSize=String, NONE_VALUE='none', useAdsPerms=()=>({canEdit:true})")
  await new Promise((resolve,reject)=>require('next/dist/compiled/webpack/webpack').webpack({
    mode:'development',devtool:false,entry:path.join(dir,'fixture.tsx'),
    output:{path:dir,filename:'dialog.js'},
    resolve:{alias:{'./shared$':path.join(dir,'perms.js'),'@':path.resolve('src')},modules:[path.resolve('node_modules'),'node_modules'],
      extensions:['.tsx','.ts','.js','.mjs']},
    module:{rules:[{test:/\.tsx?$/,loader:__filename}]}
  },(err,stats)=>err?reject(err):stats.hasErrors()?reject(Error(stats.toString({all:false,errors:true}))):resolve()))
  const browser=await require('@playwright/test').chromium.launch()
  try{
    const page=await browser.newPage()
    page.setDefaultTimeout(4000)
    await page.route('**/*',route=>route.abort())
    await page.setContent('<div id="root"></div>')
    await page.evaluate(()=>{
      window.batchNumber=0
      Object.defineProperty(window.crypto,'randomUUID',{value:()=> 'batch-'+(++window.batchNumber)})
      window.uploads=[]
      window.fetch=async (url,options)=>{
        if(url.endsWith('/analyze')){
          await new Promise(resolve=>{window.finishAnalysis=resolve})
          return Response.json({data:{recommendationId:'old'}})
        }
        if(!url.endsWith('/reports/upload')) return Response.json({data:{items:[]}})
        const fd=options.body
        const file=fd.get('searchFile') || fd.get('targetingFile')
        window.uploads.push([fd.get('uploadBatchId'),file.name])
        if(file.name==='late.csv'){
          await new Promise(resolve=>{window.rejectUpload=resolve})
          return Response.json({code:'PARSE_FAILED',message:'old-error'},{status:422})
        }
        if(file.name==='empty.csv') return Response.json({code:'PARSE_FAILED',message:'fixture'},{status:422})
        return Response.json({data:{uploadBatchId:fd.get('uploadBatchId'),
          reports:[{id:file.name,reportType:fd.has('searchFile')?'SEARCH_TERM':'TARGETING',rowCount:1}]}},{status:201})
      }
    })
    page.on('pageerror',console.error)
    await page.addScriptTag({path:path.join(dir,'dialog.js')})
    for(const input of [0,1]) await page.locator('input[type=date]').nth(input).fill('2026-01-01')
    await page.locator('input[type=file]').first().setInputFiles({
      name:'empty.csv',mimeType:'text/csv',buffer:Buffer.from('Spend,Clicks')})
    await page.getByRole('button',{name:'上传报告'}).click()
    await page.getByText(/请检查每份报告/).waitFor()
    assert.ok(await page.getByRole('button',{name:'开始分析'}).isDisabled())
    assert.equal(await page.getByText('重试分析').count(),0)
    await page.getByRole('button',{name:/移除/}).click()
    await page.locator('input[type=file]').first().setInputFiles({
      name:'fixed.csv',mimeType:'text/csv',buffer:Buffer.from('Spend,Clicks,Sales,Purchases\n2,3,8,1')})
    await page.getByRole('button',{name:'上传报告'}).click()
    await page.getByText('SEARCH_TERM：1 行').waitFor()
    assert.equal(await page.getByText(/请检查每份报告/).count(),0)
    assert.ok(await page.getByRole('button',{name:'开始分析'}).isEnabled())
    assert.deepEqual(await page.evaluate(()=>window.uploads),
      [['batch-3','empty.csv'],['batch-3','fixed.csv']])
    await page.locator('input[type=file]').last().setInputFiles({
      name:'target.csv',mimeType:'text/csv',buffer:Buffer.from('Spend,Clicks,Sales,Purchases\n2,3,8,1')})
    await page.getByRole('button',{name:'上传报告'}).click()
    await page.getByText('两份报告已收齐，尚未核对口径。').waitFor()
    assert.equal(await page.getByText('SEARCH_TERM：1 行').count(),1)
    assert.deepEqual(await page.evaluate(()=>window.uploads.at(-1)),['batch-3','target.csv'])
    await page.locator('input[type=date]').last().fill('2026-01-02')
    assert.ok(await page.getByRole('button',{name:'开始分析'}).isDisabled())
    await page.locator('input[type=file]').first().setInputFiles({
      name:'new.csv',mimeType:'text/csv',buffer:Buffer.from('Spend,Clicks,Sales,Purchases\n2,3,8,1')})
    await page.getByRole('button',{name:'上传报告'}).click()
    await page.getByText('batch-4',{exact:true}).waitFor()
    await page.getByRole('button',{name:'开始分析'}).click()
    await page.waitForFunction(()=>!!window.finishAnalysis)
    await page.evaluate(()=>window.switchAccount('second'))
    await page.getByText('batch-4',{exact:true}).waitFor({state:'detached'})
    assert.ok(await page.getByRole('button',{name:'开始分析'}).isDisabled())
    assert.equal(await page.getByText('fixed.csv').count(),0)
    await page.evaluate(async()=>{
      window.finishAnalysis()
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    })
    assert.equal(await page.evaluate(()=>!!window.staleAnalysis),false)
    for(const input of [0,1]) await page.locator('input[type=date]').nth(input).fill('2026-01-02')
    await page.locator('input[type=file]').first().setInputFiles({
      name:'late.csv',mimeType:'text/csv',buffer:Buffer.from('Spend,Clicks')})
    await page.getByRole('button',{name:'上传报告'}).click()
    await page.waitForFunction(()=>!!window.rejectUpload)
    await page.evaluate(()=>window.switchAccount('third'))
    await page.getByText('late.csv').waitFor({state:'detached'})
    await page.evaluate(async()=>{
      window.rejectUpload()
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    })
    assert.equal(await page.getByText(/请检查每份报告|old-error/).count(),0)
    console.log('PASS upload retry, date change and account switch')
  } finally {await browser.close()}
}
if(require.main===module) run().catch(error=>{console.error(error);process.exitCode=1})
