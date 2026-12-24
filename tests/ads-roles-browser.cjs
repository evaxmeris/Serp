// Offline built page, synthetic roles and permissions only.
const {chromium}=require('playwright'),assert=require('node:assert/strict')
;(async()=>{
 const browser=await chromium.launch()
 try{
  const page=await browser.newPage()
  page.setDefaultTimeout(5000)
  const permissions=['ads:view','ads:account:a','ads:account:b','order:list','inventory:list','finance:report'].map(name=>({id:name,code:name,name,module:'ads',displayName:name}))
  permissions.push({...permissions[1],id:'inactive',isActive:false,displayName:'停用账户'})
  const writes=[]
  let reads=0
  await page.route('**/*',r=>{
    const url=new URL(r.request().url()),p=url.pathname
    if(p.startsWith('/_next/static/'))return r.fulfill({path:process.cwd()+'/.next/'+p.slice(7)})
    if(p==='/settings/roles')return r.fulfill({path:process.cwd()+'/.next/server/app/settings/roles.html'})
    const ok=data=>r.fulfill({json:{success:true,data}})
    if(p==='/api/roles'){
      const n=Number(url.searchParams.get('page'))
      const items=Array.from({length:n===1?100:1},(_,i)=>({id:n+'-'+i,name:n+'-'+i,displayName:n===1?'fixture'+i:'运营测试',isActive:true,createdAt:'2026-01-01',_count:{permissions:1,users:0}}))
      return ok({items,pagination:{page:n,total:101}})
    }
    if(p==='/api/permissions')return ok({items:reads++?permissions:permissions.slice(1)})
    if(p==='/api/roles/2-0/permissions'){
      if(r.request().method()==='POST'){
        writes.push(r.request().postDataJSON())
        if(writes.length===2)return ok([permissions[0],permissions[2]])
        return r.fulfill({status:409,json:{message:'角色已变更，请重新加载'}})
      }
      return ok([permissions[0]])
    }
    return r.fulfill({status:503,json:{success:false}})
  })
  await page.addInitScript(()=>localStorage.setItem('user',JSON.stringify({name:'Test',role:'admin',permissions:['*']})))
  await page.goto('http://localhost/settings/roles')
  await page.getByLabel('运营测试操作').click()
  await page.getByRole('menuitem',{name:'配置权限'}).click()
  const save=page.getByRole('button',{name:'保存权限配置'})
  const retry=page.getByRole('button',{name:'重新读取权限'})
  await page.getByText(/权限目录或角色权限未完整加载/).waitFor()
  assert.ok(await save.isDisabled())
  await retry.click()
  await page.getByLabel('选择 广告账户范围（逐项选择）').waitFor()
  assert.ok(await page.getByLabel('选择 广告账户范围（逐项选择）').isDisabled())
  await page.getByRole('tree').getByLabel('展开').click()
  const preview=page.getByLabel('广告权限预览')
  await preview.getByText(/未选择有效广告账户范围/).waitFor()
  await page.getByLabel('选择 ads:account:a').click()
  await preview.getByText('订单利润 · 缺少订单列表、财务报表').waitFor()
  for(const code of ['order:list','finance:report'])await page.getByLabel('选择 '+code).click()
  await preview.getByText('订单利润 · 权限齐全').waitFor()
  await preview.getByText('利润与库存联查 · 缺少库存列表').waitFor()
  await page.getByLabel('选择 inventory:list').click()
  await preview.getByText('利润与库存联查 · 权限齐全').waitFor()
  for(const code of ['order:list','finance:report','inventory:list'])await page.getByLabel('选择 '+code).click()
  assert.equal(await page.getByLabel('选择 停用账户').count(),0)
  await page.getByText('将新增账户范围 · ads:account:a').waitFor()
  await save.click()
  await page.getByText(/角色已变更，请重新加载/).first().waitFor()
  assert.ok(await page.getByRole('dialog').isVisible())
  assert.deepEqual(writes,[{permissionIds:['ads:view','ads:account:a'],expectedPermissionIds:['ads:view']}])
  assert.ok(await save.isDisabled())
  await retry.click()
  await page.getByRole('tree').getByLabel('展开').click()
  assert.equal(await page.getByLabel('选择 ads:account:a').getAttribute('aria-checked'),'false')
  await page.getByLabel('选择 ads:account:b').click()
  await save.click()
  await page.getByRole('dialog').waitFor({state:'hidden'})
  assert.deepEqual(writes[1],{permissionIds:['ads:view','ads:account:b'],expectedPermissionIds:['ads:view']})
  console.log('PASS paginated role, explicit account and stale snapshot')
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
