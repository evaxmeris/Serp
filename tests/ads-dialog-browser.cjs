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
    import {RawRowDialog} from '@/components/ads/shared'
    const root=createRoot(document.getElementById('root')), client=new QueryClient()
    window.show=id=>root.render(<QueryClientProvider client={client}>
      <RawRowDialog open={!!id} reportId={id} onOpenChange={()=>window.show(null)}
        row={{rawRowIndex:0,keywordText:'sample',action:'KEEP',actionReason:'sample'}}/>
    </QueryClientProvider>)
  `)
  await new Promise((resolve,reject)=>require('next/dist/compiled/webpack/webpack').webpack({
    mode:'development',devtool:false,entry:path.join(dir,'fixture.tsx'),
    output:{path:dir,filename:'dialog.js'},
    resolve:{alias:{'@':path.resolve('src')},modules:[path.resolve('node_modules'),'node_modules'],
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
      window.calls=0
      window.fetch=async url=>{
        window.calls++
        if(window.calls>1) return Response.json({message:'withdrawn'},{status:403})
        return Response.json({data:{reportId:'s',rowIndex:0,row:{marker:'sample-only'}}})
      }
    })
    await page.addScriptTag({path:path.join(dir,'dialog.js')})
    await page.evaluate(()=>window.show('s'))
    await page.getByText('sample-only').waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({state:'hidden'})
    await page.evaluate(()=>window.show('s'))
    await page.getByText(/原始行读取失败/).waitFor()
    assert.equal(await page.getByText('sample-only').count(),0)
    assert.equal(await page.evaluate(()=>window.calls),2)
    console.log('PASS offline RawRowDialog reopen after access withdrawal')
    await page.evaluate(()=>{
      window.fetch=async(url,{signal})=>{
        if(url.includes('/slow/')) return new Promise((resolve,reject)=>{
          window.started=true
          signal.addEventListener('abort',()=>{window.cancelled=true;reject(signal.reason)})
        })
        return Response.json({data:{reportId:'next',rowIndex:0,row:{marker:'next-only'}}})
      }
      window.show('slow')
    })
    await page.waitForFunction(()=>window.started)
    await page.evaluate(()=>window.show('next'))
    await page.getByText('next-only').waitFor()
    assert.equal(await page.evaluate(()=>window.cancelled),true)
    assert.equal(await page.getByText('sample-only').count(),0)
    console.log('PASS offline rapid report switch cancels stale request')
  } finally {await browser.close()}
}
if(require.main===module) run().catch(error=>{console.error(error);process.exitCode=1})
