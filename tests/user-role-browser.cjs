// Run in a disposable Next build. Every browser request is intercepted.
const {chromium}=require('playwright'),assert=require('node:assert/strict')
;(async()=>{
 const browser=await chromium.launch()
 try{
  const page=await browser.newPage()
  page.setDefaultTimeout(6000)
  const roles=['first','primary'].map(id=>({id,name:id,displayName:id,isPrimary:id==='primary',isActive:true}))
  let permissions=['user:edit'],unavailable=false
  const writes=[]
  await page.route('**/*',r=>{
    const req=r.request(),p=new URL(req.url()).pathname
    if(p.startsWith('/_next/static/'))return r.fulfill({path:process.cwd()+'/.next/'+p.slice(7)})
    if(p==='/settings/users')return r.fulfill({path:process.cwd()+'/.next/server/app/settings/users.html'})
    const ok=data=>r.fulfill({json:{success:true,data}})
    if(req.method()!=='GET'){writes.push(req.postDataJSON());return ok({})}
    if(p==='/api/auth/me')return ok({id:'actor',role:'operator',permissions})
    if(p==='/api/users')return ok([{id:'target',email:'target@example.invalid',name:'Target',createdAt:'2026-01-01'}])
    if(p==='/api/roles')return ok(roles)
    if(p==='/api/users/target/roles')return unavailable?r.fulfill({status:403,json:{}}):ok(roles)
    return r.abort()
  })
  await page.goto('http://localhost/settings/users')
  await page.getByTitle('编辑',{exact:true}).click()
  assert.equal(await page.getByTitle('角色',{exact:true}).count(),0)
  await page.getByRole('button',{name:'保存',exact:true}).click()
  await page.getByRole('dialog').waitFor({state:'hidden'})
  assert.equal('role' in writes[0],false)
  permissions=['user:assign-role']
  await page.reload()
  await page.getByTitle('角色',{exact:true}).click()
  assert.equal(await page.getByTitle('编辑',{exact:true}).count(),0)
  await page.getByText('保存分配').click()
  await page.getByRole('dialog').waitFor({state:'hidden'})
  assert.equal(writes[1].primaryRoleId,'primary')
  unavailable=true
  await page.reload()
  const failed=page.getByTitle('角色读取失败，请刷新')
  await failed.waitFor()
  assert(await failed.isDisabled())
  unavailable=false
  await page.getByText('角色读取失败，重试').click()
  await page.getByTitle('角色',{exact:true}).click()
  await page.getByRole('button',{name:'主角色',exact:true}).waitFor()
  assert.equal(writes.length,2)
  console.log('PASS separate edit/assign scopes, primary role preservation and failed read protection')
 }finally{await browser.close()}
})().catch(error=>{console.error(error);process.exitCode=1})
